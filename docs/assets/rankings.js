/* Rankings page.
 *
 * Data comes from data/benchmarks.json, which the refresh job rebuilds from
 * public leaderboards (LMArena for vision, the Open ASR and Open TTS
 * leaderboards for audio). This file only renders; it never scores anything.
 */
(function() {
    'use strict';

    var DATA_URL = 'data/benchmarks.json';

    function fmtScore(board, value) {
        if (typeof value !== 'number' || !isFinite(value)) return '—';
        if (board.kind === 'elo') return Math.round(value).toLocaleString();
        return value.toFixed(2) + '%';
    }

    function modelHref(row) {
        if (row.or_id) return 'https://openrouter.ai/models/' + encodeURIComponent(row.or_id);
        if (row.link) return row.link;
        return '';
    }

    function renderHeader(board) {
        var h = '<section class="board" data-board="' + AIMT.escHtml(board.id) + '">';
        h += '<div class="board-head">';
        h += '<h2>' + AIMT.escHtml(board.title) + '</h2>';
        h += '<div class="board-meta">';
        h += '<span class="board-metric">' + AIMT.escHtml(board.metric) +
             (board.better === 'lower' ? ' (lower is better)' : ' (higher is better)') + '</span>';
        if (board.as_of) h += '<span class="board-date">snapshot ' + AIMT.escHtml(board.as_of) + '</span>';
        h += '<a class="board-source" href="' + AIMT.escHtml(board.source_url) +
             '" target="_blank" rel="noopener noreferrer">' + AIMT.escHtml(board.source) + '</a>';
        h += '</div></div>';
        return h;
    }

    function renderGroupSwitch(board, groups) {
        if (groups.length < 2) return '';
        var h = '<div class="board-groups" role="tablist">';
        groups.forEach(function(g, i) {
            h += '<button class="group-chip' + (i === 0 ? ' active' : '') + '" role="tab" ' +
                 'aria-selected="' + (i === 0 ? 'true' : 'false') + '" ' +
                 'data-group="' + AIMT.escHtml(g.id) + '">' + AIMT.escHtml(g.label) + '</button>';
        });
        h += '</div>';
        return h;
    }

    function renderTable(board, group) {
        var h = '<div class="board-table-wrap">';
        h += '<table class="model-table rankings-table"><thead><tr>';
        h += '<th class="col-rank">#</th>';
        h += '<th>Model</th>';
        h += '<th>Org</th>';
        h += '<th data-col="score">' + AIMT.escHtml(board.metric_short) + '</th>';
        if (board.kind === 'elo') {
            h += '<th data-col="votes">Votes</th>';
        } else {
            h += '<th>Evidence</th>';
        }
        h += '<th>License</th>';
        h += '</tr></thead><tbody>';

        group.rows.forEach(function(r) {
            var href = modelHref(r);
            var name = href
                ? '<a href="' + AIMT.escHtml(href) + '" target="_blank" rel="noopener noreferrer">' +
                  AIMT.escHtml(r.model) + '</a>'
                : AIMT.escHtml(r.model);
            var evidence = board.kind === 'elo'
                ? (r.votes ? Number(r.votes).toLocaleString() : '—')
                : (r.detail || '—');
            h += '<tr>';
            h += '<td class="col-rank">' + r.rank + '</td>';
            h += '<td class="col-model">' + name + '</td>';
            h += '<td class="col-org">' + AIMT.escHtml(r.org || '—') + '</td>';
            h += '<td data-col="score">' + fmtScore(board, r.score) + '</td>';
            var evidenceClass = board.kind === 'elo' ? 'col-detail" data-col="votes' : 'col-detail';
            h += '<td class="' + evidenceClass + '">' + AIMT.escHtml(evidence) + '</td>';
            h += '<td class="col-license">' + AIMT.escHtml(r.license || '—') + '</td>';
            h += '</tr>';
        });

        h += '</tbody></table></div>';
        return h;
    }

    function renderBoard(board) {
        var groups = board.groups || [];
        if (!groups.length) return '';
        var h = renderHeader(board);
        h += renderGroupSwitch(board, groups);
        h += '<div class="board-groups-body" data-active="' + AIMT.escHtml(groups[0].id) + '">';
        groups.forEach(function(g, i) {
            h += '<div class="group-panel' + (i === 0 ? ' active' : '') + '" data-group="' +
                 AIMT.escHtml(g.id) + '">' + renderTable(board, g) + '</div>';
        });
        h += '</div></section>';
        return h;
    }

    function wireGroupSwitches() {
        document.querySelectorAll('.board').forEach(function(board) {
            var chips = board.querySelectorAll('.group-chip');
            if (!chips.length) return;
            chips.forEach(function(chip) {
                chip.addEventListener('click', function() {
                    var id = chip.dataset.group;
                    chips.forEach(function(c) {
                        var on = c === chip;
                        c.classList.toggle('active', on);
                        c.setAttribute('aria-selected', on ? 'true' : 'false');
                    });
                    board.querySelectorAll('.group-panel').forEach(function(panel) {
                        panel.classList.toggle('active', panel.dataset.group === id);
                    });
                });
            });
        });
    }

    function initThemeButton() {
        var btn = document.getElementById('theme-toggle');
        if (!btn) return;
        btn.innerHTML = AIMT.themeIcon(document.documentElement.dataset.theme);
        btn.addEventListener('click', function() {
            AIMT.toggleTheme();
            btn.innerHTML = AIMT.themeIcon(document.documentElement.dataset.theme);
        });
    }

    function init() {
        AIMT.initTheme();
        initThemeButton();

        var root = document.getElementById('rankings');
        if (!root) return;

        fetch(DATA_URL).then(function(res) {
            if (!res.ok) throw new Error('HTTP ' + res.status);
            return res.json();
        }).then(function(data) {
            var boards = (data.boards || []).filter(function(b) {
                return b.groups && b.groups.length;
            });
            if (!boards.length) {
                root.innerHTML = '<p class="board-note">No benchmark data yet — the next refresh will fill this in.</p>';
                return;
            }
            root.innerHTML = boards.map(renderBoard).join('');
            wireGroupSwitches();
            var stamp = document.getElementById('last-updated');
            if (stamp && data.generated_at) {
                stamp.textContent = AIMT.formatTimestamp(data.generated_at) || data.generated_at;
            }
        }).catch(function(err) {
            root.innerHTML = '<p class="board-note">Could not load benchmark data (' +
                AIMT.escHtml(err.message) + ').</p>';
        });
    }

    document.addEventListener('DOMContentLoaded', init);
})();
