(function () {
    'use strict';

    // Domain -> colour. Literal (canvas cannot read CSS vars cheaply), chosen to
    // read on both the dark and light site themes.
    var DOMAIN_COLOR = {
        text: '#5b9dff',
        vision: '#46d17b',
        audio: '#a78bfa',
        unknown: '#8b93a6',
        multimodal: '#f0b429',
        tabular: '#ff6b6b'
    };
    var FALLBACK_COLOR = '#8b93a6';
    // Categorical palette for the non-domain colourings (task group / model type).
    var CAT_COLORS = ['#5b9dff', '#46d17b', '#a78bfa', '#f0b429', '#ff6b6b',
                      '#26c6da', '#ec407a', '#9ccc65', '#ffa726', '#78909c'];
    var MINE_COLOR = '#ff6b6b';
    var TAU = Math.PI * 2;
    var TOP_TYPES = 8;   // model-type colouring: top-N by count, the rest = "other"

    // The camera scales x and y INDEPENDENTLY: the fit fills the canvas in both
    // axes (the projection normalizes each PCA axis to [0,1] itself, so the aspect
    // ratio is arbitrary and stretching to fill is both honest and more legible).
    //   screen_x = ox + wx * sx
    //   screen_y = oy + (1 - wy) * sy
    var state = {
        doc: null,
        xs: null, ys: null,           // Float32Array, world coords normalised to 0..1 (y grows up)
        dom: null, task: null, mt: null,
        mine: null,
        mineHover: -1,
        colorBy: 'domain',            // domain | task | type
        focus: null,                  // isolated bucket index (current colouring), or null
        onlyMine: false,
        hover: -1,
        pad: 14,
        plotW: 0, plotH: 0,
        dim: { w: 1, h: 1, dpr: 1 },
        cam: { sx: 1, sy: 1, ox: 0, oy: 0 },
        fitX: 1, fitY: 1,             // the fit scales, the zoom-out reference
        bucket: null
    };

    function typeName(i) {
        if (!state.doc) return '';
        var t = state.doc.model_types[i];
        return t == null ? '—' : t;
    }

    // ---- bucketing: one colouring model for every legend/filter state ------ //

    function buildBucketing() {
        var doc = state.doc, n = state.xs.length;
        var labels, colors, get;

        if (state.colorBy === 'task') {
            labels = doc.task_groups.slice();
            colors = labels.map(function (_, k) { return CAT_COLORS[k % CAT_COLORS.length]; });
            get = function (i) { return state.task[i]; };
        } else if (state.colorBy === 'type') {
            var names = doc.model_types;
            var cnt = new Array(names.length).fill(0);
            var i;
            for (i = 0; i < n; i++) { var m = state.mt[i]; if (m >= 0 && m < cnt.length) cnt[m]++; }
            var order = [], k;
            for (k = 0; k < names.length; k++) if (cnt[k] > 0) order.push(k);
            order.sort(function (a, b) { return cnt[b] - cnt[a]; });
            var top = order.slice(0, TOP_TYPES), keep = {};
            top.forEach(function (kk, pos) { keep[kk] = pos; });
            labels = top.map(function (kk) { return names[kk] == null ? '—' : names[kk]; });
            labels.push('other');
            colors = top.map(function (_, pos) { return CAT_COLORS[pos % CAT_COLORS.length]; });
            colors.push(FALLBACK_COLOR);
            get = function (i) { var mm = state.mt[i]; return (mm in keep) ? keep[mm] : labels.length - 1; };
        } else {
            labels = doc.domains.slice();
            colors = labels.map(function (nm) { return DOMAIN_COLOR[nm] || FALLBACK_COLOR; });
            get = function (i) { return state.dom[i]; };
        }

        var idx = new Int32Array(n), counts = new Array(labels.length).fill(0);
        for (var j = 0; j < n; j++) {
            var b = get(j);
            if (b == null || b < 0 || b >= labels.length) b = labels.length - 1;
            idx[j] = b; counts[b]++;
        }
        state.bucket = { idx: idx, labels: labels, colors: colors, counts: counts };
        state.focus = null;
        state.hover = -1;
    }

    // ---- camera ------------------------------------------------------------ //

    function clamp(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }

    // Fit a world-space box [x0,y0,x1,y1] into the plot area, independent per axis.
    function fitBBox(x0, y0, x1, y1, margin) {
        margin = margin == null ? 0.06 : margin;
        var W = Math.max(1e-6, x1 - x0), H = Math.max(1e-6, y1 - y0);
        var sx = state.plotW / (W * (1 + margin));
        var sy = state.plotH / (H * (1 + margin));
        var ox = state.pad + (state.plotW - W * sx) / 2 - x0 * sx;
        var oy = state.pad + (state.plotH - H * sy) / 2 - (1 - y1) * sy;
        return { sx: sx, sy: sy, ox: ox, oy: oy };
    }

    function bboxFor(test) {
        var xs = state.xs, ys = state.ys, n = xs.length;
        var x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity, any = false;
        for (var i = 0; i < n; i++) {
            if (test && !test(i)) continue;
            any = true;
            if (xs[i] < x0) x0 = xs[i];
            if (xs[i] > x1) x1 = xs[i];
            if (ys[i] < y0) y0 = ys[i];
            if (ys[i] > y1) y1 = ys[i];
        }
        return any ? [x0, y0, x1, y1] : [0, 0, 1, 1];
    }

    function mineBBox() {
        if (!state.mine || !state.mine.length) return [0, 0, 1, 1];
        var x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
        state.mine.forEach(function (m) {
            if (m.x < x0) x0 = m.x; if (m.x > x1) x1 = m.x;
            if (m.y < y0) y0 = m.y; if (m.y > y1) y1 = m.y;
        });
        return [x0, y0, x1, y1];
    }

    // Re-organise the view around the current filter (isolated bucket / only-mine / all).
    function resetView(animate) {
        var bb;
        if (state.onlyMine) bb = mineBBox();
        else if (state.focus !== null) bb = bboxFor(function (i) { return state.bucket.idx[i] === state.focus; });
        else bb = [0, 0, 1, 1];
        var cam = fitBBox(bb[0], bb[1], bb[2], bb[3]);
        if (!state.onlyMine && state.focus === null) { state.fitX = cam.sx; state.fitY = cam.sy; }
        applyCam(cam, animate);
    }

    function applyCam(cam, animate) {
        if (!animate) { state.cam = cam; draw(); return; }
        var from = { sx: state.cam.sx, sy: state.cam.sy, ox: state.cam.ox, oy: state.cam.oy };
        var t0 = performance.now(), dur = 380;
        function step(t) {
            var u = Math.min(1, (t - t0) / dur);
            u = u < 0.5 ? 2 * u * u : 1 - Math.pow(-2 * u + 2, 2) / 2;  // easeInOutQuad
            state.cam = {
                sx: from.sx + (cam.sx - from.sx) * u,
                sy: from.sy + (cam.sy - from.sy) * u,
                ox: from.ox + (cam.ox - from.ox) * u,
                oy: from.oy + (cam.oy - from.oy) * u
            };
            draw();
            if (u < 1) requestAnimationFrame(step);
        }
        requestAnimationFrame(step);
    }

    function zoomAt(mx, my, f) {
        var c = state.cam;
        var k = clamp((c.sx / state.fitX) * f, 0.65, 400);   // zoom level vs the fit
        var sx = state.fitX * k, sy = state.fitY * k;
        var wx = (mx - c.ox) / c.sx, wy = 1 - (my - c.oy) / c.sy;
        state.cam = { sx: sx, sy: sy, ox: mx - wx * sx, oy: my - (1 - wy) * sy };
        draw();
    }

    function panBy(dx, dy) { state.cam.ox += dx; state.cam.oy += dy; draw(); }

    // ---- render ------------------------------------------------------------ //

    function canvasSize(canvas) {
        var rect = canvas.getBoundingClientRect();
        var dpr = window.devicePixelRatio || 1;
        var w = Math.max(320, rect.width), h = Math.round(w * 0.52);
        canvas.width = Math.round(w * dpr);
        canvas.height = Math.round(h * dpr);
        canvas.style.height = h + 'px';
        return { w: w, h: h, dpr: dpr };
    }

    function draw() {
        var canvas = document.getElementById('atlas-canvas');
        if (!canvas || !state.xs || !state.bucket) return;
        var dim = canvasSize(canvas); state.dim = dim;
        var ctx = canvas.getContext('2d');
        ctx.setTransform(dim.dpr, 0, 0, dim.dpr, 0, 0);
        ctx.clearRect(0, 0, dim.w, dim.h);
        state.plotW = dim.w - state.pad * 2;
        state.plotH = dim.h - state.pad * 2;

        var c = state.cam, sx = c.sx, sy = c.sy, ox = c.ox, oy = c.oy;
        var n = state.xs.length, xs = state.xs, ys = state.ys, b = state.bucket.idx;
        var vx0 = -4, vx1 = dim.w + 4, vy0 = -4, vy1 = dim.h + 4;
        var buckets = state.bucket.colors.length;

        // One pass per bucket: fillStyle set `buckets` times, not n times, and
        // points outside the viewport are culled so deep zoom stays cheap.
        for (var d = 0; d < buckets; d++) {
            var isFocus = state.focus === null || state.focus === d;
            if (state.onlyMine) ctx.globalAlpha = 0.03;
            else ctx.globalAlpha = state.focus === null ? 0.55 : (isFocus ? 0.85 : 0.045);
            ctx.fillStyle = state.bucket.colors[d];
            for (var i = 0; i < n; i++) {
                if (b[i] !== d) continue;
                var px = ox + xs[i] * sx; if (px < vx0 || px > vx1) continue;
                var py = oy + (1 - ys[i]) * sy; if (py < vy0 || py > vy1) continue;
                ctx.fillRect(px, py, 1.35, 1.35);
            }
        }
        ctx.globalAlpha = 1;

        drawMine(ctx, dim, c);

        if (state.hover >= 0) {
            var hx = ox + xs[state.hover] * sx, hy = oy + (1 - ys[state.hover]) * sy;
            ctx.strokeStyle = '#ffffff'; ctx.lineWidth = 1.5;
            ctx.beginPath(); ctx.arc(hx, hy, 4, 0, TAU); ctx.stroke();
        }
        if (state.mineHover >= 0 && state.mine) {
            var mm = state.mine[state.mineHover];
            var mxp = ox + mm.x * sx, myp = oy + (1 - mm.y) * sy;
            ctx.strokeStyle = '#ffffff'; ctx.lineWidth = 2;
            ctx.beginPath(); ctx.arc(mxp, myp, 8.5, 0, TAU); ctx.stroke();
        }
    }

    function drawMine(ctx, dim, c) {
        var mine = state.mine;
        if (!mine || !mine.length) return;
        var sx = c.sx, sy = c.sy, ox = c.ox, oy = c.oy;
        ctx.font = '600 11px ui-sans-serif, system-ui, sans-serif';
        ctx.textBaseline = 'middle';
        var placed = [];   // label de-overlap: two models can sit on the same point
        for (var i = 0; i < mine.length; i++) {
            var px = ox + mine[i].x * sx, py = oy + (1 - mine[i].y) * sy;
            if (px < -80 || px > dim.w + 80 || py < -24 || py > dim.h + 24) continue;
            ctx.beginPath(); ctx.arc(px, py, 5, 0, TAU);
            ctx.fillStyle = '#ffffff'; ctx.fill();
            ctx.lineWidth = 2.5; ctx.strokeStyle = MINE_COLOR; ctx.stroke();
            var label = mine[i].name, lw = ctx.measureText(label).width, lx = px + 9;
            if (lx + lw > dim.w - 4) lx = px - 9 - lw;   // flip near the right edge
            var ly = py, guard = 0;
            while (guard++ < 14 && placed.some(function (p) {
                return Math.abs(p.ly - ly) < 13 && !(lx + lw < p.lx || lx > p.lx + p.lw);
            })) ly += 14;
            if (ly !== py) {   // connector back to the ring it belongs to
                ctx.strokeStyle = 'rgba(255,107,107,0.55)'; ctx.lineWidth = 1;
                ctx.beginPath(); ctx.moveTo(px, py); ctx.lineTo(lx, ly); ctx.stroke();
                ctx.lineWidth = 2.5;
            }
            placed.push({ lx: lx, ly: ly, lw: lw });
            ctx.fillStyle = MINE_COLOR; ctx.fillText(label, lx, ly);
        }
    }

    // ---- hit-testing (screen space, so the independent scales are handled) -- //

    function nearestMine(mx, my) {
        if (!state.mine || !state.mine.length) return -1;
        var c = state.cam, best = -1, bestD = 11 * 11;
        for (var i = 0; i < state.mine.length; i++) {
            var px = c.ox + state.mine[i].x * c.sx, py = c.oy + (1 - state.mine[i].y) * c.sy;
            var dx = px - mx, dy = py - my, dd = dx * dx + dy * dy;
            if (dd < bestD) { bestD = dd; best = i; }
        }
        return best;
    }

    function nearestIndex(mx, my) {
        if (state.onlyMine) return -1;
        var c = state.cam, sx = c.sx, sy = c.sy, ox = c.ox, oy = c.oy;
        var n = state.xs.length, idx = state.bucket.idx, focus = state.focus;
        var vx0 = -8, vx1 = state.dim.w + 8, vy0 = -8, vy1 = state.dim.h + 8;
        var best = -1, bestD = 11 * 11;
        for (var i = 0; i < n; i++) {
            if (focus !== null && idx[i] !== focus) continue;
            var px = ox + state.xs[i] * sx; if (px < vx0 || px > vx1) continue;
            var py = oy + (1 - state.ys[i]) * sy; if (py < vy0 || py > vy1) continue;
            var dx = px - mx, dy = py - my, dd = dx * dx + dy * dy;
            if (dd < bestD) { bestD = dd; best = i; }
        }
        return best;
    }

    // ---- interactions: hover, wheel-zoom, drag-pan, pinch, buttons --------- //

    function initCanvasInteractions() {
        var canvas = document.getElementById('atlas-canvas');
        var tip = document.getElementById('atlas-tooltip');
        if (!canvas || !tip) return;

        var pending = null, raf = false, drag = null, pinch = null;
        var pointers = {};

        function pt(e) {
            var r = canvas.getBoundingClientRect();
            return { x: e.clientX - r.left, y: e.clientY - r.top, cx: e.clientX, cy: e.clientY };
        }

        function applyHover() {
            raf = false;
            if (!pending) return;
            var m = nearestMine(pending.x, pending.y);
            var idx = m < 0 ? nearestIndex(pending.x, pending.y) : -1;
            if (m !== state.mineHover || idx !== state.hover) {
                state.mineHover = m; state.hover = idx; draw();
            }
            if (m < 0 && idx < 0) { tip.style.display = 'none'; return; }
            var rows;
            if (m >= 0) {
                var mm = state.mine[m];
                rows = ['<strong>' + AIMT.escHtml(mm.name) + '</strong>',
                        AIMT.escHtml(mm.model),
                        'ours · nn ' + AIMT.escHtml(mm.domain || '—') + ' / ' + AIMT.escHtml(mm.type || '—'),
                        'nn cos ' + (mm.cos != null ? Number(mm.cos).toFixed(4) : '—')];
            } else {
                rows = ['<strong>' + AIMT.escHtml(state.doc.domains[state.dom[idx]]) + '</strong>',
                        'task: ' + AIMT.escHtml(state.doc.task_groups[state.task[idx]]),
                        'type: ' + AIMT.escHtml(typeName(state.mt[idx])),
                        'model idx: ' + idx];
            }
            tip.innerHTML = rows.join('<br>');
            tip.style.display = 'block';
            var wrap = canvas.parentElement.getBoundingClientRect();
            var tx = pending.cx - wrap.left, ty = pending.cy - wrap.top;
            tip.style.left = Math.min(tx + 14, wrap.width - 150) + 'px';
            tip.style.top = Math.max(ty - 10, 4) + 'px';
        }

        canvas.addEventListener('pointerdown', function (e) {
            canvas.setPointerCapture(e.pointerId);
            pointers[e.pointerId] = pt(e);
            var ids = Object.keys(pointers);
            if (ids.length === 1) { drag = { x: e.clientX, y: e.clientY, moved: false }; }
            else if (ids.length >= 2) { drag = null; pinch = { prev: null }; }
        });

        canvas.addEventListener('pointermove', function (e) {
            var p = pt(e);
            if (pointers[e.pointerId] != null) pointers[e.pointerId] = p;
            var ids = Object.keys(pointers);

            if (pinch && ids.length >= 2) {   // two-finger pinch zoom
                var a = pointers[ids[0]], b = pointers[ids[1]];
                var d = Math.hypot(a.x - b.x, a.y - b.y);
                var mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
                if (pinch.prev) zoomAt(mid.x, mid.y, d / pinch.prev);
                pinch.prev = d;
                return;
            }
            if (drag) {   // drag-pan
                var dx = e.clientX - drag.x, dy = e.clientY - drag.y;
                if (!drag.moved && (Math.abs(dx) > 2 || Math.abs(dy) > 2)) { drag.moved = true; tip.style.display = 'none'; }
                if (drag.moved) panBy(dx, dy);
                drag.x = e.clientX; drag.y = e.clientY;
                return;
            }
            pending = p;   // hover
            if (!raf) { raf = true; requestAnimationFrame(applyHover); }
        });

        function up(e) {
            if (pointers[e.pointerId] != null) {
                delete pointers[e.pointerId];
                try { canvas.releasePointerCapture(e.pointerId); } catch (err) { /* already released */ }
            }
            if (Object.keys(pointers).length < 2) pinch = null;
            if (Object.keys(pointers).length === 0) drag = null;
        }
        canvas.addEventListener('pointerup', up);
        canvas.addEventListener('pointercancel', up);
        canvas.addEventListener('pointerleave', function () {
            if (!drag && !pinch) {
                tip.style.display = 'none';
                if (state.hover !== -1 || state.mineHover !== -1) { state.hover = -1; state.mineHover = -1; draw(); }
            }
        });

        canvas.addEventListener('wheel', function (e) {
            e.preventDefault();
            var p = pt(e);
            zoomAt(p.x, p.y, e.deltaY < 0 ? 1.15 : 1 / 1.15);
        }, { passive: false });

        canvas.addEventListener('dblclick', function () { state.focus = null; syncChips(); resetView(true); });
    }

    // ---- legend + stats ---------------------------------------------------- //

    function syncChips() {
        var el = document.getElementById('atlas-legend');
        if (!el) return;
        el.querySelectorAll('.atlas-chip').forEach(function (x) {
            x.classList.toggle('active', state.focus !== null && parseInt(x.getAttribute('data-b'), 10) === state.focus);
        });
    }

    function renderLegend() {
        var el = document.getElementById('atlas-legend');
        if (!el || !state.bucket) return;
        var bk = state.bucket;
        el.innerHTML = bk.labels.map(function (name, i) {
            return '<button class="atlas-chip" data-b="' + i + '">' +
                '<span class="dot" style="background:' + bk.colors[i] + '"></span>' +
                AIMT.escHtml(name) +
                ' <span class="n">' + bk.counts[i].toLocaleString() + '</span>' +
                '</button>';
        }).join('');
        el.querySelectorAll('.atlas-chip').forEach(function (b) {
            b.addEventListener('click', function () {
                var i = parseInt(b.getAttribute('data-b'), 10);
                state.focus = (state.focus === i) ? null : i;
                syncChips();
                resetView(true);   // re-organise the view around the isolated group
            });
        });
    }

    function renderStats() {
        var s = state.doc.stats;
        var el = document.getElementById('atlas-stats');
        if (!el) return;
        function card(label, value, sub) {
            return '<div class="stat-card"><div class="stat-value">' + value + '</div>' +
                '<div class="stat-label">' + AIMT.escHtml(label) + '</div>' +
                (sub ? '<div class="stat-sub">' + AIMT.escHtml(sub) + '</div>' : '') + '</div>';
        }
        var cards =
            card('Models in the map', state.doc.shown.toLocaleString(), 'of ' + state.doc.total.toLocaleString() + ' in the pool') +
            card('Nearest neighbour is same domain', (s.nn_same_domain * 100).toFixed(1) + '%', 'the headline clustering result') +
            card('Same task group', (s.nn_same_task_group * 100).toFixed(1) + '%', 'generative / discriminative');
        var a = s.anchors || {};
        var nMeta = (state.mine && state.mine.length) || a.fingerprinted || 0;
        if (nMeta) {
            var sub = 'named models pinned on the anonymous map';
            if (a.median_nn_cos != null) sub += ' · median nn cos ' + a.median_nn_cos.toFixed(3);
            cards += card('Fingerprinted by us', String(nMeta), sub);
            if (a.types_anchored) {
                cards += card('Clusters anchored', a.types_anchored + ' / ' + a.types_total,
                    (a.typed_coverage * 100).toFixed(1) + '% of typed models covered · ' +
                    a.domains_anchored + ' / ' + a.domains_total + ' domains');
            }
        }
        el.innerHTML = cards;
        var tot = document.getElementById('atlas-total');
        if (tot) tot.textContent = state.doc.total.toLocaleString();
        document.getElementById('atlas-scale').textContent = 'Theta-' + state.doc.scale;
        document.getElementById('atlas-projection').textContent = state.doc.projection;
    }

    // ---- control bar ------------------------------------------------------- //

    function initControls() {
        var sel = document.getElementById('atlas-colorby');
        if (sel) sel.addEventListener('change', function () {
            state.colorBy = sel.value;
            buildBucketing();
            renderLegend();
            syncChips();
            resetView(false);
        });

        var om = document.getElementById('atlas-onlymine');
        if (om) om.addEventListener('change', function () {
            state.onlyMine = om.checked;
            if (om.checked) { state.focus = null; syncChips(); }
            resetView(true);
        });

        var zi = document.getElementById('atlas-zoom-in');
        if (zi) zi.addEventListener('click', function () { zoomAt(state.dim.w / 2, state.dim.h / 2, 1.3); });
        var zo = document.getElementById('atlas-zoom-out');
        if (zo) zo.addEventListener('click', function () { zoomAt(state.dim.w / 2, state.dim.h / 2, 1 / 1.3); });
        var rs = document.getElementById('atlas-reset');
        if (rs) rs.addEventListener('click', function () { state.focus = null; syncChips(); resetView(true); });
    }

    function initThemeButton() {
        var btn = document.getElementById('theme-toggle');
        if (!btn) return;
        btn.innerHTML = AIMT.themeIcon(document.documentElement.dataset.theme);
        btn.addEventListener('click', function () {
            AIMT.toggleTheme();
            btn.innerHTML = AIMT.themeIcon(document.documentElement.dataset.theme);
        });
    }

    var resizeTimer = null;
    window.addEventListener('resize', function () {
        clearTimeout(resizeTimer);
        resizeTimer = setTimeout(function () { draw(); resetView(false); }, 150);
    });

    document.addEventListener('DOMContentLoaded', async function () {
        AIMT.initTheme();
        initThemeButton();
        initControls();
        initCanvasInteractions();
        try {
            // no-cache => revalidate with the server, so the atlas data is never
            // served stale to a returning visitor (asset ?v= only covers js/css).
            var res = await fetch('./data/theta-atlas.json', { cache: 'no-cache' });
            if (!res.ok) throw new Error('HTTP ' + res.status);
            var doc = await res.json();
            state.doc = doc;
            var pts = doc.points, n = pts.length;
            state.xs = new Float32Array(n);
            state.ys = new Float32Array(n);
            state.dom = new Int32Array(n);
            state.task = new Int32Array(n);
            state.mt = new Int32Array(n);
            for (var i = 0; i < n; i++) {
                state.xs[i] = pts[i][0] / 4095;
                state.ys[i] = pts[i][1] / 4095;
                state.dom[i] = pts[i][2];
                state.task[i] = pts[i][3];
                state.mt[i] = pts[i][4];
            }
            state.mine = (doc.mine || []).map(function (m) {
                return {
                    name: m.name, model: m.model, x: m.x / 4095, y: m.y / 4095,
                    domain: m.nn_domain, task: m.nn_task, type: m.nn_type, cos: m.nn_cos
                };
            });
            buildBucketing();
            AIMT.applyFreshness(doc.generated_at);
            renderStats();
            renderLegend();
            draw();            // first paint sets plotW/plotH
            resetView(false);  // fit the whole cloud and record the zoom-out reference
        } catch (e) {
            console.error('Failed to load Theta atlas:', e);
            var el = document.getElementById('atlas-canvas');
            if (el) el.parentElement.insertAdjacentHTML('beforeend',
                '<p class="error">Could not load the atlas data.</p>');
        }
    });
})();
