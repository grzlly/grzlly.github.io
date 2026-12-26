(function () {
  'use strict';

  function createTheoryStudio(ctx) {
    const {
      DATA,
      QUESTION_BY_ID,
      getState,
      getTopicById,
      getTopicStats,
      hasTheorySections,
      escapeHtml,
      renderCodeBoxHtml,
      formatCorrectText,
      normalizeText,
      shuffle,
      bindSpoilerToggle,
      startSession,
      showView
    } = ctx;

    let activeTopicId = DATA.topics.length ? DATA.topics[0].id : null;
    let activeTopicTab = 'theory'; // 'theory' | 'cheatsheet'

    function openTopicInStudio(topicId, targetSectionId) {
      activeTopicId = topicId;
      const topic = getTopicById(topicId);
      activeTopicTab = hasTheorySections(topic) ? 'theory' : 'cheatsheet';
      showView('topics');

      if (targetSectionId) {
        requestAnimationFrame(() => {
          const el = document.getElementById(`lesson-${targetSectionId}`);
          if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
        });
      }
    }

    // ---------- VISUAL DIAGRAM RENDERER ----------
    function splitDiagramItem(raw) {
      const str = String(raw || '').trim();
      const arrowIdx = str.indexOf('→');
      if (arrowIdx > 0) {
        return {
          head: str.slice(0, arrowIdx).trim(),
          tail: str.slice(arrowIdx + 1).trim()
        };
      }
      const colonIdx = str.indexOf(':');
      if (colonIdx > 0 && colonIdx < 48) {
        return {
          head: str.slice(0, colonIdx).trim(),
          tail: str.slice(colonIdx + 1).trim()
        };
      }
      return { head: str, tail: '' };
    }

    function renderCoordsSvg() {
      return `
        <div class="coords-svg-wrap">
          <svg class="coords-svg" viewBox="0 0 380 220" role="img" aria-label="Система координат AWT и направление углов drawArc">
            <defs>
              <marker id="axisArrow" viewBox="0 0 10 10" refX="7" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
                <path d="M 1 1 L 8 5 L 1 9" fill="none" stroke="var(--accent)" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>
              </marker>
              <marker id="arcArrow" viewBox="0 0 10 10" refX="7" refY="5" markerWidth="5" markerHeight="5" orient="auto-start-reverse">
                <path d="M 1 1 L 8 5 L 1 9" fill="none" stroke="var(--success)" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>
              </marker>
            </defs>

            <g stroke="var(--border)" stroke-width="0.7" opacity="0.7">
              <line x1="36" y1="70" x2="215" y2="70"/>
              <line x1="36" y1="110" x2="215" y2="110"/>
              <line x1="36" y1="150" x2="215" y2="150"/>
              <line x1="76" y1="30" x2="76" y2="190"/>
              <line x1="116" y1="30" x2="116" y2="190"/>
              <line x1="156" y1="30" x2="156" y2="190"/>
              <line x1="196" y1="30" x2="196" y2="190"/>
            </g>

            <line x1="36" y1="30" x2="220" y2="30" stroke="var(--accent)" stroke-width="1.8" marker-end="url(#axisArrow)"/>
            <line x1="36" y1="30" x2="36" y2="196" stroke="var(--accent)" stroke-width="1.8" marker-end="url(#axisArrow)"/>
            <circle cx="36" cy="30" r="3.5" fill="var(--accent)"/>
            <text x="14" y="22" fill="var(--text)" font-size="11" font-family="var(--font-mono)" font-weight="600">(0, 0)</text>
            <text x="200" y="22" fill="var(--accent)" font-size="11" font-family="var(--font-mono)" font-weight="600">+X</text>
            <text x="12" y="196" fill="var(--accent)" font-size="11" font-family="var(--font-mono)" font-weight="600">+Y</text>

            <rect x="76" y="70" width="110" height="72" rx="2" fill="var(--accent-soft)" stroke="var(--accent)" stroke-width="1.6" stroke-dasharray="4 3"/>
            <circle cx="76" cy="70" r="3.5" fill="var(--warn)"/>
            <text x="82" y="64" fill="var(--warn)" font-size="10.5" font-family="var(--font-mono)" font-weight="600">(x, y)</text>
            <text x="112" y="109" fill="var(--text)" font-size="11" font-family="var(--font-mono)">w × h</text>
            <text x="76" y="158" fill="var(--text-muted)" font-size="10.5" font-family="var(--font-mono)">drawRect(x, y, w, h)</text>

            <line x1="240" y1="22" x2="240" y2="200" stroke="var(--border)" stroke-width="1" stroke-dasharray="3 3"/>

            <text x="262" y="26" fill="var(--text)" font-size="11" font-family="var(--font-mono)" font-weight="600">Углы drawArc</text>
            <circle cx="310" cy="112" r="44" fill="none" stroke="var(--border-strong)" stroke-width="1.2" stroke-dasharray="3 3"/>
            <line x1="258" y1="112" x2="362" y2="112" stroke="var(--border)" stroke-width="1"/>
            <line x1="310" y1="60" x2="310" y2="164" stroke="var(--border)" stroke-width="1"/>
            <path d="M 354 112 A 44 44 0 0 0 310 68" fill="none" stroke="var(--success)" stroke-width="2.2" marker-end="url(#arcArrow)"/>
            <text x="357" y="116" fill="var(--text)" font-size="10.5" font-family="var(--font-mono)">0°</text>
            <text x="298" y="56" fill="var(--success)" font-size="10.5" font-family="var(--font-mono)" font-weight="600">+90°</text>
            <text x="246" y="116" fill="var(--text-muted)" font-size="10.5" font-family="var(--font-mono)">180°</text>
            <text x="296" y="178" fill="var(--text-muted)" font-size="10.5" font-family="var(--font-mono)">-90°</text>
            <text x="255" y="198" fill="var(--success)" font-size="10" font-family="var(--font-sans)">+ против часовой</text>
          </svg>
        </div>
      `;
    }

    function renderDiagramHtml(diagram) {
      if (!diagram || !Array.isArray(diagram.items) || diagram.items.length === 0) return '';
      const type = diagram.type || 'flow';
      const titleHtml = diagram.title ? `<div class="diagram-title">${escapeHtml(diagram.title)}</div>` : '';
      let bodyHtml = '';

      if (type === 'flow') {
        const arrowSvg = '<span class="diagram-flow-arrow" aria-hidden="true"><svg width="16" height="16" viewBox="0 0 16 16" fill="none"><path d="M3 8H13M13 8L9.5 4.5M13 8L9.5 11.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg></span>';
        bodyHtml = `<div class="diagram-flow">${diagram.items.map((item, idx) => {
          const { head, tail } = splitDiagramItem(item);
          const node = `
            <div class="diagram-flow-node">
              <span class="diagram-flow-step">Шаг ${idx + 1}</span>
              <span class="diagram-node-head">${escapeHtml(head)}</span>
              ${tail ? `<span class="diagram-node-tail">${escapeHtml(tail)}</span>` : ''}
            </div>
          `;
          return idx < diagram.items.length - 1 ? node + arrowSvg : node;
        }).join('')}</div>`;
      } else if (type === 'hierarchy') {
        bodyHtml = `<div class="diagram-hierarchy">${diagram.items.map((raw, idx) => {
          const leadingSpaces = (String(raw).match(/^(\s+)/) || ['', ''])[1].length;
          const explicitDepth = leadingSpaces >= 2 ? Math.min(3, Math.floor(leadingSpaces / 2)) : null;
          const depth = explicitDepth !== null ? explicitDepth : Math.min(idx, 3);
          const { head, tail } = splitDiagramItem(raw);
          return `
            <div class="diagram-tree-item" data-depth="${depth}" style="--depth: ${depth}">
              <span class="diagram-tree-branch">${depth === 0 ? 'Корень' : '└'}</span>
              <div>
                <div class="diagram-node-head">${escapeHtml(head)}</div>
                ${tail ? `<div class="diagram-node-tail">${escapeHtml(tail)}</div>` : ''}
              </div>
            </div>
          `;
        }).join('')}</div>`;
      } else if (type === 'layers') {
        bodyHtml = `<div class="diagram-layers">${diagram.items.map((raw, idx) => {
          const { head, tail } = splitDiagramItem(raw);
          return `
            <div class="diagram-layer-band">
              <div>
                <span class="diagram-layer-index">Уровень ${idx + 1}</span>
                <span class="diagram-node-head">${escapeHtml(head)}</span>
              </div>
              ${tail ? `<span class="diagram-node-tail">${escapeHtml(tail)}</span>` : ''}
            </div>
          `;
        }).join('')}</div>`;
      } else if (type === 'coords') {
        const legendItems = diagram.items.map((raw) => {
          const { head, tail } = splitDiagramItem(raw);
          return `
            <div class="coords-legend-item">
              <div class="diagram-node-head">${escapeHtml(head)}</div>
              ${tail ? `<div class="diagram-node-tail">${escapeHtml(tail)}</div>` : ''}
            </div>
          `;
        }).join('');
        bodyHtml = `
          <div class="diagram-coords-layout">
            ${renderCoordsSvg()}
            <div class="diagram-coords-legend">${legendItems}</div>
          </div>
        `;
      } else {
        bodyHtml = `<div class="diagram-matrix">${diagram.items.map((raw) => {
          const { head, tail } = splitDiagramItem(raw);
          return `
            <div class="diagram-matrix-cell">
              <span class="diagram-node-head">${escapeHtml(head)}</span>
              ${tail ? `<span class="diagram-node-tail">${escapeHtml(tail)}</span>` : ''}
            </div>
          `;
        }).join('')}</div>`;
      }

      return `<div class="diagram-block">${titleHtml}${bodyHtml}</div>`;
    }

    // ---------- INTERACTIVE THEORY & CHEATSHEET STUDIO ----------
    function renderTopicsSidebar() {
      const list = document.getElementById('topicsSidebarList');
      if (!list) return;
      list.innerHTML = '';

      DATA.topics.forEach((topic, idx) => {
        const stats = getTopicStats(topic.id);
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `sidebar-topic-btn${topic.id === activeTopicId ? ' active' : ''}`;
        btn.innerHTML = `
          <div class="sidebar-topic-row">
            <span class="sidebar-topic-name"><span class="sidebar-topic-num">${idx + 1}.</span>${escapeHtml(topic.shortTitle)}</span>
            <span class="sidebar-topic-stat">${stats.correct}/${stats.total}</span>
          </div>
          <div class="sidebar-mini-bar">
            <div class="sidebar-mini-fill ${stats.pct === 100 ? 'is-done' : ''}" style="width: ${stats.pct}%"></div>
          </div>
        `;
        btn.addEventListener('click', () => {
          activeTopicId = topic.id;
          if (activeTopicTab === 'theory' && !hasTheorySections(topic)) {
            activeTopicTab = 'cheatsheet';
          } else if (hasTheorySections(topic)) {
            activeTopicTab = 'theory';
          }
          renderTopicsSidebar();
          renderActiveTopicStage();
          const studio = document.getElementById('topicsStudyStudio');
          if (studio && window.scrollY > studio.offsetTop) {
            studio.scrollIntoView({ behavior: 'smooth', block: 'start' });
          }
        });
        list.appendChild(btn);
      });
    }

    function renderTheoryTabHtml(topic) {
      const sections = topic.theorySections || [];
      if (sections.length === 0) {
        return '<div class="empty-state">Интерактивные уроки для этой темы скоро появятся. Воспользуйтесь вкладкой «Шпаргалка за 10 сек».</div>';
      }

      const curState = getState();
      const tocHtml = sections.length > 1
        ? `<nav class="lesson-toc" aria-label="Оглавление темы">
            ${sections.map((sec, i) => `
              <a class="lesson-toc-link" href="#lesson-${escapeHtml(sec.id || `${topic.id}-${i}`)}">
                ${i + 1}. ${escapeHtml(sec.title)}
              </a>
            `).join('')}
          </nav>`
        : '';

      const lessonsHtml = sections.map((sec, idx) => {
        const secId = sec.id || `${topic.id}-sec-${idx + 1}`;
        const conceptsHtml = Array.isArray(sec.concepts) && sec.concepts.length
          ? `<div class="concepts-grid">
              ${sec.concepts.map((c) => `
                <div class="concept-item">
                  <div class="concept-label">${escapeHtml(c.label)}</div>
                  <p class="concept-text">${escapeHtml(c.text)}</p>
                </div>
              `).join('')}
            </div>`
          : '';

        const codeEx = sec.codeExample && sec.codeExample.code ? sec.codeExample : null;
        const codeHtml = codeEx
          ? `<div class="lesson-code-wrap ${codeEx.caption ? 'has-caption' : ''}">
              ${renderCodeBoxHtml(codeEx.code, codeEx.title || 'Пример на Java')}
              ${codeEx.caption ? `<div class="code-caption">${escapeHtml(codeEx.caption)}</div>` : ''}
            </div>`
          : '';

        const diagramHtml = sec.diagram ? renderDiagramHtml(sec.diagram) : '';

        const pitfallHtml = sec.pitfall
          ? `<div class="pitfall-callout">
              <span class="pitfall-icon" aria-hidden="true">
                <svg width="18" height="18" viewBox="0 0 18 18" fill="none">
                  <path d="M9 2.2L16.2 15H1.8L9 2.2Z" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/>
                  <path d="M9 7V10.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>
                  <circle cx="9" cy="13" r="0.9" fill="currentColor"/>
                </svg>
              </span>
              <div>
                <div class="pitfall-title">Ловушка на экзамене</div>
                <p class="pitfall-text">${escapeHtml(sec.pitfall)}</p>
              </div>
            </div>`
          : '';

        const linkedIds = Array.isArray(sec.linkedQuestions) ? sec.linkedQuestions : [];
        const linkedQuestions = linkedIds.map((id) => QUESTION_BY_ID.get(id)).filter(Boolean);
        const linkedMastered = linkedQuestions.filter((q) => curState.solved[q.id] && curState.solved[q.id].correct).length;

        const linkedHtml = linkedQuestions.length
          ? `<div class="linked-block" data-linked-section="${escapeHtml(secId)}">
              <div class="linked-block-head">
                <div class="linked-block-meta">
                  <span class="linked-block-title">Связанные вопросы из базы (${linkedQuestions.length})</span>
                  <span class="linked-block-sub">Освоено ${linkedMastered} из ${linkedQuestions.length}</span>
                </div>
                <button type="button" class="btn btn-primary btn-sm linked-practice-btn" data-sec-idx="${idx}">
                  Прорешать подтему (${linkedQuestions.length} вопр.)
                </button>
              </div>
              <details class="linked-q-drawer">
                <summary class="linked-q-summary">Раскрыть вопросы и разбор прямо здесь (${linkedQuestions.length})</summary>
                <div class="linked-q-list">
                  ${linkedQuestions.map((q) => {
                    const isSolved = curState.solved[q.id] && curState.solved[q.id].correct;
                    const isMistake = curState.mistakes.includes(q.id);
                    const statusCls = isSolved ? 'is-solved' : isMistake ? 'is-mistake' : 'is-new';
                    const statusLbl = isSolved ? 'Освоен' : isMistake ? 'В ошибках' : 'Новый';
                    return `
                      <div class="linked-q-item">
                        <div class="linked-q-top">
                          <span class="linked-q-status ${statusCls}">${statusLbl}</span>
                          <span class="q-meta-line">${escapeHtml(q.sourceLabel)}</span>
                        </div>
                        <div class="linked-q-prompt">${escapeHtml(q.prompt)}</div>
                        ${q.code ? renderCodeBoxHtml(q.code, 'Java') : ''}
                        <button type="button" class="btn btn-outline btn-sm spoiler-toggle-btn">Показать верный ответ и разбор</button>
                        <div class="spoiler-body" style="display:none;">
                          <div class="review-answer-row is-good">
                            <strong>Правильный ответ:</strong> <code>${escapeHtml(formatCorrectText(q))}</code>
                          </div>
                          <div class="review-exp">${escapeHtml(q.explanation)}</div>
                        </div>
                      </div>
                    `;
                  }).join('')}
                </div>
              </details>
            </div>`
          : '';

        return `
          <article class="lesson-section" id="lesson-${escapeHtml(secId)}">
            <header class="lesson-head">
              <div class="lesson-title-row">
                <span class="lesson-num">Урок ${idx + 1}</span>
                <h3>${escapeHtml(sec.title)}</h3>
              </div>
              ${sec.summary ? `<p class="lesson-summary">${escapeHtml(sec.summary)}</p>` : ''}
            </header>
            ${conceptsHtml}
            ${codeHtml}
            ${diagramHtml}
            ${pitfallHtml}
            ${linkedHtml}
          </article>
        `;
      }).join('');

      return tocHtml + lessonsHtml;
    }

    function renderCheatsheetTabHtml(topic) {
      const algoHtml = Array.isArray(topic.quickAlgo) && topic.quickAlgo.length
        ? `<section class="cheat-section">
            <h3 class="cheat-heading">Алгоритм решения задач по теме</h3>
            <div class="algo-box">
              <ol class="algo-list">${topic.quickAlgo.map((s) => `<li>${escapeHtml(s)}</li>`).join('')}</ol>
            </div>
          </section>`
        : '';

      const tableHtml = topic.cheatTable && Array.isArray(topic.cheatTable.rows)
        ? `<section class="cheat-section">
            <h3 class="cheat-heading">${escapeHtml(topic.cheatTable.title)}</h3>
            <div class="table-scroll">
              <table class="ref-table">
                <thead>
                  <tr>${topic.cheatTable.headers.map((h) => `<th>${escapeHtml(h)}</th>`).join('')}</tr>
                </thead>
                <tbody>
                  ${topic.cheatTable.rows.map((r) => `
                    <tr>${r.map((cell, ci) => ci === 0 ? `<td><code>${escapeHtml(cell)}</code></td>` : `<td>${escapeHtml(cell)}</td>`).join('')}</tr>
                  `).join('')}
                </tbody>
              </table>
            </div>
          </section>`
        : '';

      const keyPointsHtml = Array.isArray(topic.keyPoints) && topic.keyPoints.length
        ? `<section class="cheat-section">
            <h3 class="cheat-heading">Ключевые правила и краевые случаи компилятора</h3>
            <ul class="keypoints-list">${topic.keyPoints.map((p) => `<li>${escapeHtml(p)}</li>`).join('')}</ul>
          </section>`
        : '';

      const guides = Array.isArray(topic.taskGuides) ? topic.taskGuides : [];
      const guidesHtml = guides.length
        ? `<section class="cheat-section">
            <details class="guides-details" open>
              <summary class="guides-summary">Типовые приёмы решения для экзаменационных задач (${guides.length})</summary>
              <div class="table-scroll">
                <table class="ref-table">
                  <thead>
                    <tr>
                      <th>Тип задачи</th>
                      <th>Как решить</th>
                      <th>Правило / итог</th>
                    </tr>
                  </thead>
                  <tbody>
                    ${guides.map((g) => `
                      <tr>
                        <td><strong>${escapeHtml(g.pattern)}</strong></td>
                        <td>${escapeHtml(g.howTo)}</td>
                        <td><code>${escapeHtml(g.answer)}</code></td>
                      </tr>
                    `).join('')}
                  </tbody>
                </table>
              </div>
            </details>
          </section>`
        : '';

      return algoHtml + tableHtml + keyPointsHtml + guidesHtml;
    }

    function renderActiveTopicStage() {
      const stage = document.getElementById('topicsAccordion');
      if (!stage) return;

      const topicIdx = DATA.topics.findIndex((t) => t.id === activeTopicId);
      const safeIdx = topicIdx >= 0 ? topicIdx : 0;
      const topic = DATA.topics[safeIdx];
      if (!topic) return;

      activeTopicId = topic.id;
      const topicHasTheory = hasTheorySections(topic);
      if (!topicHasTheory && activeTopicTab === 'theory') {
        activeTopicTab = 'cheatsheet';
      }

      const stats = getTopicStats(topic.id);
      const prevTopic = safeIdx > 0 ? DATA.topics[safeIdx - 1] : null;
      const nextTopic = safeIdx < DATA.topics.length - 1 ? DATA.topics[safeIdx + 1] : null;

      const contentHtml = activeTopicTab === 'theory' && topicHasTheory
        ? renderTheoryTabHtml(topic)
        : renderCheatsheetTabHtml(topic);

      stage.innerHTML = `
        <header class="stage-header">
          <div class="stage-header-top">
            <div class="stage-title-group">
              <h2>${escapeHtml(topic.title)}</h2>
              <p class="stage-desc">${escapeHtml(topic.description)}</p>
            </div>
            <button type="button" class="btn btn-primary" id="stageTrainTopicBtn">
              Тренировать всю тему (${stats.total})
            </button>
          </div>

          <div class="stage-controls-bar">
            <div class="segmented-control" role="tablist" aria-label="Режим изучения темы">
              ${topicHasTheory ? `<button type="button" class="seg-btn ${activeTopicTab === 'theory' ? 'active' : ''}" data-topic-tab="theory" role="tab" aria-selected="${activeTopicTab === 'theory'}">Интерактивная теория</button>` : ''}
              <button type="button" class="seg-btn ${activeTopicTab === 'cheatsheet' ? 'active' : ''}" data-topic-tab="cheatsheet" role="tab" aria-selected="${activeTopicTab === 'cheatsheet'}">Шпаргалка за 10 сек</button>
            </div>

            <div class="stage-progress-inline">
              <div class="progress-bar-bg">
                <div class="progress-bar-fill ${stats.pct === 100 ? 'is-done' : ''}" style="width: ${stats.pct}%"></div>
              </div>
              <span class="stage-progress-text">Освоено ${stats.correct} из ${stats.total}</span>
            </div>
          </div>
        </header>

        <div class="stage-body">${contentHtml}</div>

        <footer class="stage-footer-nav">
          ${prevTopic ? `
            <button type="button" class="stage-nav-btn is-prev" data-jump-topic="${escapeHtml(prevTopic.id)}">
              <span class="stage-nav-dir">← Предыдущая тема</span>
              <span class="stage-nav-name">${escapeHtml(prevTopic.shortTitle)}</span>
            </button>
          ` : '<span></span>'}
          ${nextTopic ? `
            <button type="button" class="stage-nav-btn is-next" data-jump-topic="${escapeHtml(nextTopic.id)}">
              <span class="stage-nav-dir">Следующая тема →</span>
              <span class="stage-nav-name">${escapeHtml(nextTopic.shortTitle)}</span>
            </button>
          ` : ''}
        </footer>
      `;

      const trainBtn = stage.querySelector('#stageTrainTopicBtn');
      if (trainBtn) {
        trainBtn.addEventListener('click', () => {
          startSession({
            mode: 'training',
            title: topic.shortTitle,
            questions: shuffle(stats.questions)
          });
        });
      }

      stage.querySelectorAll('[data-topic-tab]').forEach((tabBtn) => {
        tabBtn.addEventListener('click', () => {
          activeTopicTab = tabBtn.dataset.topicTab;
          renderActiveTopicStage();
        });
      });

      stage.querySelectorAll('.linked-practice-btn').forEach((btn) => {
        btn.addEventListener('click', () => {
          const secIdx = Number(btn.dataset.secIdx);
          const sec = (topic.theorySections || [])[secIdx];
          if (!sec || !Array.isArray(sec.linkedQuestions)) return;
          const qs = sec.linkedQuestions.map((id) => QUESTION_BY_ID.get(id)).filter(Boolean);
          startSession({
            mode: 'training',
            title: `${topic.shortTitle}: ${sec.title}`,
            questions: shuffle(qs)
          });
        });
      });

      stage.querySelectorAll('.linked-q-item').forEach((itemEl) => {
        bindSpoilerToggle(itemEl, 'Показать верный ответ и разбор', 'Скрыть ответ');
      });

      stage.querySelectorAll('[data-jump-topic]').forEach((btn) => {
        btn.addEventListener('click', () => {
          openTopicInStudio(btn.dataset.jumpTopic);
        });
      });
    }

    function renderTopicsStudyView() {
      const sub = document.getElementById('topicsSubtitle');
      if (sub) {
        sub.textContent = `Интерактивные уроки со схемами, разбором кода и связанными вопросами по ${DATA.topics.length} темам Java (${DATA.questions.length} вопросов)`;
      }
      const currentTopic = getTopicById(activeTopicId);
      if (activeTopicTab === 'theory' && !hasTheorySections(currentTopic)) {
        activeTopicTab = 'cheatsheet';
      }
      renderTopicsSidebar();
      renderActiveTopicStage();
    }

    // ---------- UNIFIED SEARCH (THEORY SECTIONS + QUESTIONS) ----------
    function renderQuestionSearch(query) {
      const resultsEl = document.getElementById('questionSearchResults');
      const countEl = document.getElementById('questionSearchCount');
      const clearBtn = document.getElementById('searchClearBtn');
      if (!resultsEl || !countEl) return;

      const qNorm = normalizeText(query);
      if (clearBtn) clearBtn.style.display = qNorm ? 'inline-block' : 'none';

      if (!qNorm) {
        resultsEl.innerHTML = '';
        resultsEl.style.display = 'none';
        countEl.textContent = '';
        return;
      }

      const theoryHits = [];
      DATA.topics.forEach((topic) => {
        if (hasTheorySections(topic)) {
          topic.theorySections.forEach((sec) => {
            const hay = [
              topic.title,
              sec.title,
              sec.summary || '',
              sec.pitfall || '',
              sec.codeExample ? `${sec.codeExample.title || ''} ${sec.codeExample.code || ''} ${sec.codeExample.caption || ''}` : '',
              Array.isArray(sec.concepts) ? sec.concepts.map((c) => `${c.label} ${c.text}`).join(' ') : '',
              sec.diagram && Array.isArray(sec.diagram.items) ? `${sec.diagram.title || ''} ${sec.diagram.items.join(' ')}` : ''
            ].join(' ').toLowerCase();

            if (hay.includes(qNorm)) {
              theoryHits.push({
                topicId: topic.id,
                topicTitle: topic.shortTitle,
                sectionId: sec.id || '',
                title: sec.title,
                excerpt: sec.summary || ''
              });
            }
          });
        } else {
          const hay = [
            topic.title,
            topic.description || '',
            Array.isArray(topic.quickAlgo) ? topic.quickAlgo.join(' ') : '',
            Array.isArray(topic.keyPoints) ? topic.keyPoints.join(' ') : ''
          ].join(' ').toLowerCase();
          if (hay.includes(qNorm)) {
            theoryHits.push({
              topicId: topic.id,
              topicTitle: topic.shortTitle,
              sectionId: '',
              title: topic.title,
              excerpt: topic.description || ''
            });
          }
        }
      });

      const qMatches = DATA.questions.filter((q) => {
        const topic = getTopicById(q.topic);
        const hay = [
          topic.title,
          q.prompt,
          q.code || '',
          q.explanation || '',
          q.sourceLabel || '',
          Array.isArray(q.options) ? q.options.join(' ') : ''
        ].join(' ').toLowerCase();
        return hay.includes(qNorm);
      });

      const totalHits = theoryHits.length + qMatches.length;
      countEl.textContent = `Найдено: ${totalHits}`;
      resultsEl.style.display = 'block';
      resultsEl.innerHTML = '';

      if (totalHits === 0) {
        resultsEl.innerHTML = '<div class="empty-state">По вашему запросу ничего не найдено.</div>';
        return;
      }

      if (theoryHits.length > 0) {
        const theoryGroup = document.createElement('div');
        theoryGroup.className = 'search-group';
        theoryGroup.innerHTML = `
          <div class="search-group-head">
            <h3 class="search-group-title">Разделы теории (${theoryHits.length})</h3>
          </div>
          <div class="search-theory-list">
            ${theoryHits.slice(0, 8).map((hit, i) => `
              <button type="button" class="search-theory-hit" data-hit-idx="${i}">
                <div class="search-theory-topic">${escapeHtml(hit.topicTitle)}</div>
                <div class="search-theory-title">${escapeHtml(hit.title)}</div>
                <div class="search-theory-excerpt">${escapeHtml(hit.excerpt)}</div>
              </button>
            `).join('')}
          </div>
        `;
        theoryGroup.querySelectorAll('.search-theory-hit').forEach((btn) => {
          btn.addEventListener('click', () => {
            const hit = theoryHits[Number(btn.dataset.hitIdx)];
            if (!hit) return;
            const input = document.getElementById('questionSearchInput');
            if (input) input.value = '';
            renderQuestionSearch('');
            openTopicInStudio(hit.topicId, hit.sectionId);
          });
        });
        resultsEl.appendChild(theoryGroup);
      }

      if (qMatches.length > 0) {
        const qGroup = document.createElement('div');
        qGroup.className = 'search-group';
        qGroup.innerHTML = `
          <div class="search-group-head">
            <h3 class="search-group-title">Вопросы из базы (${qMatches.length})</h3>
            <button type="button" class="btn btn-primary btn-sm" id="trainSearchMatchesBtn">
              Прорешать найденные (${qMatches.length})
            </button>
          </div>
          <div class="review-list" id="searchQuestionsList"></div>
        `;

        qGroup.querySelector('#trainSearchMatchesBtn').addEventListener('click', () => {
          startSession({
            mode: 'training',
            title: `Поиск: ${query.trim()}`,
            questions: shuffle(qMatches)
          });
        });

        const qListEl = qGroup.querySelector('#searchQuestionsList');
        qMatches.slice(0, 20).forEach((q) => {
          const topic = getTopicById(q.topic);
          const card = document.createElement('article');
          card.className = 'review-card';
          card.innerHTML = `
            <div class="q-top-row">
              <span class="q-number">${escapeHtml(topic.shortTitle)}</span>
              <span class="q-meta-line">${escapeHtml(q.sourceLabel)}</span>
            </div>
            <div class="review-prompt">${escapeHtml(q.prompt)}</div>
            ${q.code ? renderCodeBoxHtml(q.code, 'Java') : ''}
            <button type="button" class="btn btn-outline btn-sm spoiler-toggle-btn">Показать верный ответ и разбор</button>
            <div class="spoiler-body" style="display:none;">
              <div class="review-answer-row is-good">
                <strong>Правильный ответ:</strong> <code>${escapeHtml(formatCorrectText(q))}</code>
              </div>
              <div class="review-exp">${escapeHtml(q.explanation)}</div>
            </div>
          `;
          bindSpoilerToggle(card, 'Показать верный ответ и разбор', 'Скрыть ответ');
          qListEl.appendChild(card);
        });

        resultsEl.appendChild(qGroup);
      }
    }

    return {
      renderTopicsStudyView,
      openTopicInStudio,
      renderQuestionSearch
    };
  }

  window.createTheoryStudio = createTheoryStudio;
})();
