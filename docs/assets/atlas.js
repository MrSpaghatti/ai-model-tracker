(function () {
    'use strict';

    // Domain -> colour. Kept literal (canvas cannot read CSS vars cheaply) but
    // chosen to read on both the dark and light site themes.
    var DOMAIN_COLOR = {
        text: '#5b9dff',
        vision: '#46d17b',
        audio: '#a78bfa',
        unknown: '#8b93a6',
        multimodal: '#f0b429',
        tabular: '#ff6b6b'
    };
    var FALLBACK_COLOR = '#8b93a6';

    var state = {
        doc: null,
        xs: null, ys: null,       // Float32Array, normalised to 0..1
        dom: null, task: null, mt: null, // Int32Array label indices
        active: null,             // domain label focused, or null
        hover: -1,
        pad: 14
    };

    function colorFor(idx) {
        if (!state.doc) return FALLBACK_COLOR;
        var name = state.doc.domains[idx];
        return DOMAIN_COLOR[name] || FALLBACK_COLOR;
    }

    function typeName(i) {
        if (!state.doc) return '';
        var t = state.doc.model_types[i];
        return t == null ? '—' : t;
    }

    // ---- canvas ----------------------------------------------------------- //

    function canvasSize(canvas) {
        var rect = canvas.getBoundingClientRect();
        var dpr = window.devicePixelRatio || 1;
        var w = Math.max(320, rect.width);
        var h = Math.round(w * 0.52);
        canvas.width = Math.round(w * dpr);
        canvas.height = Math.round(h * dpr);
        canvas.style.height = h + 'px';
        return { w: w, h: h, dpr: dpr };
    }

    function draw() {
        var canvas = document.getElementById('atlas-canvas');
        if (!canvas || !state.xs) return;
        var dim = canvasSize(canvas);
        var ctx = canvas.getContext('2d');
        ctx.setTransform(dim.dpr, 0, 0, dim.dpr, 0, 0);
        ctx.clearRect(0, 0, dim.w, dim.h);

        var pad = state.pad;
        var plotW = dim.w - pad * 2;
        var plotH = dim.h - pad * 2;
        state.plotW = plotW; state.plotH = plotH;

        var n = state.xs.length;
        var i, px, py;

        // One pass per domain so fillStyle is set six times, not n times.
        var domains = state.doc.domains;
        for (var d = 0; d < domains.length; d++) {
            var focus = state.active === null || state.active === d;
            ctx.globalAlpha = state.active === null ? 0.55 : (focus ? 0.8 : 0.05);
            ctx.fillStyle = colorFor(d);
            for (i = 0; i < n; i++) {
                if (state.dom[i] !== d) continue;
                px = pad + state.xs[i] * plotW;
                py = pad + (1 - state.ys[i]) * plotH;
                ctx.fillRect(px, py, 1.35, 1.35);
            }
        }
        ctx.globalAlpha = 1;

        // Models WE have fingerprinted (theta-encoder registry) — the "named
        // fork" laid over the anonymous population. Red ring, name label.
        var mine = state.mine;
        if (mine && mine.length) {
            ctx.font = '600 11px ui-sans-serif, system-ui, sans-serif';
            ctx.textBaseline = 'middle';
            var placed = [];   // de-overlap labels: two models can be the same point
            for (i = 0; i < mine.length; i++) {
                px = pad + mine[i].x * plotW;
                py = pad + (1 - mine[i].y) * plotH;
                ctx.beginPath();
                ctx.arc(px, py, 5, 0, Math.PI * 2);
                ctx.fillStyle = '#ffffff';
                ctx.fill();
                ctx.lineWidth = 2.5;
                ctx.strokeStyle = '#ff6b6b';
                ctx.stroke();
                var label = mine[i].name;
                var lw = ctx.measureText(label).width;
                var lx = px + 9;
                if (lx + lw > pad + plotW) lx = px - 9 - lw;  // flip near the right edge
                var ly = py, guard = 0;
                while (guard++ < 12 && placed.some(function (p) {
                    return Math.abs(p.ly - ly) < 12 && !(lx + lw < p.lx || lx > p.lx + p.lw);
                })) ly += 13;
                if (ly !== py) {   // connector back to the ring it belongs to
                    ctx.strokeStyle = 'rgba(255,107,107,0.55)';
                    ctx.lineWidth = 1;
                    ctx.beginPath(); ctx.moveTo(px, py); ctx.lineTo(lx, ly); ctx.stroke();
                    ctx.lineWidth = 2.5;
                }
                placed.push({ lx: lx, ly: ly, lw: lw });
                ctx.fillStyle = '#ff6b6b';
                ctx.fillText(label, lx, ly);
            }
        }

        if (state.hover >= 0) {
            i = state.hover;
            px = pad + state.xs[i] * plotW;
            py = pad + (1 - state.ys[i]) * plotH;
            ctx.strokeStyle = '#ffffff';
            ctx.lineWidth = 1.5;
            ctx.beginPath();
            ctx.arc(px, py, 4, 0, Math.PI * 2);
            ctx.stroke();
        }
    }

    // ---- hover ------------------------------------------------------------ //

    function nearestIndex(mx, my) {
        var pad = state.pad;
        if (mx < pad || my < pad || mx > pad + state.plotW || my > pad + state.plotH) return -1;
        var ux = (mx - pad) / state.plotW;
        var uy = 1 - (my - pad) / state.plotH;
        var best = -1, bestD = 0.0009; // ~radius of 0.03 in normalised units
        var n = state.xs.length;
        for (var i = 0; i < n; i++) {
            var dx = state.xs[i] - ux, dy = state.ys[i] - uy;
            var dd = dx * dx + dy * dy;
            if (dd < bestD) { bestD = dd; best = i; }
        }
        return best;
    }

    function initHover() {
        var canvas = document.getElementById('atlas-canvas');
        var tip = document.getElementById('atlas-tooltip');
        if (!canvas || !tip) return;
        var pending = null, raf = false;

        function apply() {
            raf = false;
            if (!pending) return;
            var idx = nearestIndex(pending.x, pending.y);
            if (idx !== state.hover) {
                state.hover = idx;
                draw();
            }
            if (idx < 0) { tip.style.display = 'none'; return; }
            var row = [
                '<strong>' + AIMT.escHtml(state.doc.domains[state.dom[idx]]) + '</strong>',
                'task: ' + AIMT.escHtml(state.doc.task_groups[state.task[idx]]) ,
                'type: ' + AIMT.escHtml(typeName(state.mt[idx])),
                'model idx: ' + idx
            ].join('<br>');
            tip.innerHTML = row;
            tip.style.display = 'block';
            var wrap = canvas.parentElement.getBoundingClientRect();
            var tx = pending.cx - wrap.left, ty = pending.cy - wrap.top;
            tip.style.left = Math.min(tx + 14, wrap.width - 160) + 'px';
            tip.style.top = Math.max(ty - 10, 4) + 'px';
        }

        canvas.addEventListener('mousemove', function (e) {
            // nearestIndex() works in canvas-LOCAL CSS px (0..plotW, matching the
            // space draw() paints in). clientX/clientY are VIEWPORT coords, so
            // subtracting the canvas offset is what keeps the hit-test under the
            // cursor; without it every lookup is shifted by the canvas position.
            var rect = canvas.getBoundingClientRect();
            pending = { x: e.clientX - rect.left, y: e.clientY - rect.top,
                        cx: e.clientX, cy: e.clientY };
            if (!raf) { raf = true; requestAnimationFrame(apply); }
        });
        canvas.addEventListener('mouseleave', function () {
            tip.style.display = 'none';
            if (state.hover !== -1) { state.hover = -1; draw(); }
        });
    }

    // ---- legend + stats --------------------------------------------------- //

    function renderLegend() {
        var el = document.getElementById('atlas-legend');
        if (!el || !state.doc) return;
        var counts = state.doc.counts.domain;
        el.innerHTML = state.doc.domains.map(function (name, i) {
            return '<button class="atlas-chip" data-d="' + i + '">' +
                '<span class="dot" style="background:' + colorFor(i) + '"></span>' +
                AIMT.escHtml(name) +
                ' <span class="n">' + (counts[name] != null ? counts[name].toLocaleString() : '') + '</span>' +
                '</button>';
        }).join('');
        el.querySelectorAll('.atlas-chip').forEach(function (b) {
            b.addEventListener('click', function () {
                var d = parseInt(b.getAttribute('data-d'), 10);
                state.active = (state.active === d) ? null : d;
                el.querySelectorAll('.atlas-chip').forEach(function (x) {
                    x.classList.toggle('active', state.active !== null && parseInt(x.getAttribute('data-d'), 10) === state.active);
                });
                draw();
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
        if (state.mine && state.mine.length) {
            cards += card('Fingerprinted by us', String(state.mine.length),
                'named models pinned on the anonymous map');
        }
        el.innerHTML = cards;
        document.getElementById('atlas-scale').textContent = 'Theta-' + state.doc.scale;
        document.getElementById('atlas-projection').textContent = state.doc.projection;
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
        resizeTimer = setTimeout(draw, 150);
    });

    document.addEventListener('DOMContentLoaded', async function () {
        AIMT.initTheme();
        initThemeButton();
        initHover();
        try {
            // no-cache => revalidate with the server, so the atlas data is never
            // served stale to a returning visitor (asset ?v= only covers js/css).
            var res = await fetch('./data/theta-atlas.json', { cache: 'no-cache' });
            if (!res.ok) throw new Error('HTTP ' + res.status);
            var doc = await res.json();
            state.doc = doc;
            var pts = doc.points;
            var n = pts.length;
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
                    name: m.name, x: m.x / 4095, y: m.y / 4095,
                    domain: m.nn_domain, type: m.nn_type, cos: m.nn_cos, model: m.model
                };
            });
            AIMT.applyFreshness(doc.generated_at);
            renderStats();
            renderLegend();
            draw();
        } catch (e) {
            console.error('Failed to load Theta atlas:', e);
            var el = document.getElementById('atlas-canvas');
            if (el) el.parentElement.insertAdjacentHTML('beforeend',
                '<p class="error">Could not load the atlas data.</p>');
        }
    });
})();
