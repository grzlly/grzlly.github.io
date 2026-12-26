(function () {
  'use strict';

  const DATA = window.TUTOR_DATA;
  const STORAGE_KEY = 'java_tutor_state_v1';
  const SESSION_KEY = 'java_tutor_session_v1';
  const EXAM_QUESTION_COUNT = 30;
  const EXAM_DURATION_SEC = 25 * 60;

  let state = loadState();
  let session = null; // active quiz/exam session
  let timerInterval = null;
  let lastResults = null;

  // ---------- STATE & STORAGE ----------
  function defaultState() {
    return {
      theme: 'dark',
      solved: {},
      mistakes: [],
      examHistory: []
    };
  }

  function loadState() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return defaultState();
      const parsed = JSON.parse(raw);
      return {
        theme: parsed.theme === 'light' ? 'light' : 'dark',
        solved: parsed.solved && typeof parsed.solved === 'object' ? parsed.solved : {},
        mistakes: Array.isArray(parsed.mistakes) ? parsed.mistakes : [],
        examHistory: Array.isArray(parsed.examHistory) ? parsed.examHistory : []
      };
    } catch (_) {
      return defaultState();
    }
  }

  function saveState() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch (_) {
      // ignore storage quota errors
    }
  }

  function saveSession() {
    try {
      if (!session) {
        localStorage.removeItem(SESSION_KEY);
        return;
      }
      const payload = {
        mode: session.mode,
        title: session.title,
        questionIds: session.questions.map((q) => q.id),
        optionOrders: session.optionOrders,
        index: session.index,
        answers: session.answers,
        checked: session.checked,
        endsAt: session.endsAt,
        startedAt: session.startedAt
      };
      localStorage.setItem(SESSION_KEY, JSON.stringify(payload));
    } catch (_) {
      // ignore storage errors
    }
  }

  function restoreSession() {
    try {
      const raw = localStorage.getItem(SESSION_KEY);
      if (!raw) return;
      const saved = JSON.parse(raw);
      if (!saved || !Array.isArray(saved.questionIds) || saved.questionIds.length === 0) return;
      const byId = new Map(DATA.questions.map((q) => [q.id, q]));
      const questions = saved.questionIds.map((id) => byId.get(id)).filter(Boolean);
      if (questions.length === 0) return;

      const optionOrders = {};
      questions.forEach((q) => {
        if (q.type !== 'input' && Array.isArray(q.options)) {
          const ord = saved.optionOrders && Array.isArray(saved.optionOrders[q.id])
            ? saved.optionOrders[q.id]
            : null;
          const valid = ord && ord.length === q.options.length && ord.every((i) => i >= 0 && i < q.options.length);
          optionOrders[q.id] = valid ? ord : shuffle(q.options.map((_, i) => i));
        }
      });

      session = {
        mode: saved.mode === 'exam' || saved.mode === 'mistakes' ? saved.mode : 'training',
        title: saved.title || 'Восстановленная сессия',
        questions,
        optionOrders,
        index: Math.min(Math.max(0, Number(saved.index) || 0), questions.length - 1),
        answers: saved.answers && typeof saved.answers === 'object' ? saved.answers : {},
        checked: saved.checked && typeof saved.checked === 'object' ? saved.checked : {},
        endsAt: saved.mode === 'exam' ? Number(saved.endsAt) || (Date.now() + EXAM_DURATION_SEC * 1000) : 0,
        startedAt: Number(saved.startedAt) || Date.now()
      };

      setupSessionUI();
      if (session.mode === 'exam' && getRemainingSec() <= 0) {
        finalizeSession(true);
      } else {
        renderQuestion();
      }
    } catch (_) {
      localStorage.removeItem(SESSION_KEY);
    }
  }

  // ---------- UTILS ----------
  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  const JAVA_TYPES = 'int|double|boolean|String|Integer|Exception|RuntimeException|ArithmeticException|NumberFormatException|NullPointerException|ClassCastException|ArrayIndexOutOfBoundsException|Object|Graphics|Graphics2D|Color|Canvas|Shape|Rectangle2D|Ellipse2D|Line2D|Arc2D|Path2D|Polygon|Point|Dimension|Rectangle|Timer|TimerTask|JFrame|JDialog|JPanel|JList|JTable|JSpinner|JRadioButton|JCheckBox|JMenuBar|JMenu|JMenuItem|JToolBar|JTextField|JButton|JOptionPane|ButtonGroup|DefaultListModel|DefaultTableModel|SpinnerNumberModel|AbstractAction|ActionEvent|ChangeEvent|ListSelectionEvent|FileDialog|ArrayList|List|WindowAdapter|WindowEvent';
  const JAVA_TYPE_EXACT_RE = new RegExp(`^(?:${JAVA_TYPES})$`);
  const JAVA_TOKEN_RE = new RegExp(
    `(\\/\\/[^\\n]*|&quot;(?:\\\\.|[^&\\n])*?&quot;|@[A-Za-z_]\\w*|non-sealed|\\b(?:public|private|protected|class|interface|extends|implements|abstract|final|static|void|return|new|this|super|try|catch|finally|throw|throws|if|else|for|while|true|false|null|instanceof|sealed|permits)\\b|\\b(?:${JAVA_TYPES})\\b|\\b\\d+(?:\\.\\d+)?\\b)`,
    'g'
  );

  function highlightJava(code) {
    const escaped = escapeHtml(code);

    return escaped.replace(JAVA_TOKEN_RE, (match) => {
      if (match.startsWith('//')) return `<span class="tok-com">${match}</span>`;
      if (match.startsWith('&quot;')) return `<span class="tok-str">${match}</span>`;
      if (match.startsWith('@')) return `<span class="tok-ann">${match}</span>`;
      if (/^\d/.test(match)) return `<span class="tok-num">${match}</span>`;
      if (JAVA_TYPE_EXACT_RE.test(match)) {
        return `<span class="tok-type">${match}</span>`;
      }
      return `<span class="tok-kw">${match}</span>`;
    });
  }

  function isCodeLikeOption(text) {
    return /[{};()\[\]=]|\b(public|private|protected|class|interface|extends|implements|void|int|double|boolean|String|static|final|abstract|super|this|new|return|sealed|permits|non-sealed)\b/.test(text);
  }

  function copyToClipboard(text) {
    if (navigator.clipboard && window.isSecureContext) {
      return navigator.clipboard.writeText(text).catch(() => fallbackCopy(text));
    }
    return fallbackCopy(text);
  }

  function fallbackCopy(text) {
    return new Promise((resolve, reject) => {
      try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand('copy');
        document.body.removeChild(ta);
        if (ok) resolve();
        else reject(new Error('copy failed'));
      } catch (err) {
        reject(err);
      }
    });
  }

  function shuffle(arr) {
    const copy = arr.slice();
    for (let i = copy.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [copy[i], copy[j]] = [copy[j], copy[i]];
    }
    return copy;
  }

  function getTopicById(id) {
    return DATA.topics.find((t) => t.id === id) || { id, title: id, shortTitle: id, icon: '📘' };
  }

  function normalizeText(val) {
    return String(val || '').trim().replace(/\s+/g, ' ').toLowerCase();
  }

  function isAnswerCorrect(question, userAnswer) {
    if (userAnswer === undefined || userAnswer === null) return false;
    if (question.type === 'single') {
      return userAnswer === question.correct;
    }
    if (question.type === 'multiple') {
      if (!Array.isArray(userAnswer)) return false;
      const a = userAnswer.slice().sort((x, y) => x - y);
      const b = question.correct.slice().sort((x, y) => x - y);
      return a.length === b.length && a.every((v, idx) => v === b[idx]);
    }
    if (question.type === 'input') {
      const norm = normalizeText(userAnswer);
      if (!norm) return false;
      return question.correct.some((ans) => normalizeText(ans) === norm);
    }
    return false;
  }

  function hasUserAnswered(question, userAnswer) {
    if (question.type === 'single') return typeof userAnswer === 'number';
    if (question.type === 'multiple') return Array.isArray(userAnswer) && userAnswer.length > 0;
    if (question.type === 'input') return normalizeText(userAnswer).length > 0;
    return false;
  }

  function formatAnswerText(question, ans) {
    if (!hasUserAnswered(question, ans)) return 'Нет ответа';
    if (question.type === 'single') return question.options[ans];
    if (question.type === 'multiple') return ans.map((i) => question.options[i]).join(' | ');
    return String(ans);
  }

  function formatCorrectText(question) {
    if (question.type === 'single') return question.options[question.correct];
    if (question.type === 'multiple') return question.correct.map((i) => question.options[i]).join(' | ');
    return question.correct[0];
  }

  function formatTime(sec) {
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }

  // ---------- NAVIGATION ----------
  function showView(viewName) {
    document.querySelectorAll('.view').forEach((v) => v.classList.remove('active'));
    const target = document.getElementById(`view-${viewName}`);
    if (target) target.classList.add('active');

    document.querySelectorAll('.nav-tab').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.view === viewName);
    });

    if (viewName === 'home') renderHome();
    if (viewName === 'mistakes') renderMistakesView();
    if (viewName === 'topics') renderTopicsStudyView();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  function applyTheme() {
    document.documentElement.setAttribute('data-theme', state.theme);
  }

  // ---------- HOME RENDER ----------
  function renderHome() {
    const total = DATA.questions.length;
    const validIds = new Set(DATA.questions.map((q) => q.id));
    const solvedIds = Object.keys(state.solved).filter((id) => validIds.has(id));
    const solvedCount = solvedIds.length;
    const correctCount = solvedIds.filter((id) => state.solved[id].correct).length;
    const unlearnedCount = total - correctCount;
    const acc = solvedCount > 0 ? Math.round((correctCount / solvedCount) * 100) + '%' : '—';

    document.getElementById('statSolved').textContent = `${correctCount} / ${total}`;
    document.getElementById('statAccuracy').textContent = acc;
    document.getElementById('statMistakes').textContent = String(state.mistakes.length);
    document.getElementById('statExams').textContent = String(state.examHistory.length);
    document.getElementById('mistakesBadge').textContent = String(state.mistakes.length);

    const unlearnedBtn = document.getElementById('startUnlearnedBtn');
    if (unlearnedBtn) {
      unlearnedBtn.textContent = unlearnedCount > 0
        ? `Добить неизученные (${unlearnedCount})`
        : 'Все вопросы освоены';
      unlearnedBtn.disabled = unlearnedCount === 0;
    }

    // Update dynamic source counts on quick mode buttons and hero button
    const allBtn = document.getElementById('startAllTrainingBtn');
    if (allBtn) allBtn.textContent = `Все темы (${total})`;

    const testsCount = DATA.questions.filter((q) =>
      q.source === 'test1' || q.source === 'test2' || q.source === 'test3' || q.source === 'moodle'
    ).length;
    const manualCount = DATA.questions.filter((q) => q.source === 'manual').length;
    const csCount = DATA.questions.filter((q) => q.source === 'cs_adapted').length;
    const testsBtn = document.querySelector('[data-start-source="tests"]');
    const manualBtn = document.querySelector('[data-start-source="manual"]');
    const csBtn = document.querySelector('[data-start-source="cs_adapted"]');
    if (testsBtn) testsBtn.textContent = `Начать (${testsCount} вопр.)`;
    if (manualBtn) manualBtn.textContent = `Начать (${manualCount} вопр.)`;
    if (csBtn) csBtn.textContent = `Начать (${csCount} вопр.)`;

    const grid = document.getElementById('homeTopicsGrid');
    grid.innerHTML = '';

    DATA.topics.forEach((topic, idx) => {
      const tQuestions = DATA.questions.filter((q) => q.topic === topic.id);
      const tSolved = tQuestions.filter((q) => state.solved[q.id]);
      const tCorrect = tSolved.filter((q) => state.solved[q.id].correct);
      const pct = tQuestions.length ? Math.round((tCorrect.length / tQuestions.length) * 100) : 0;

      const card = document.createElement('div');
      card.className = 'topic-card';
      card.innerHTML = `
        <div class="topic-top">
          <div class="topic-title-wrap">
            <span class="topic-icon">${String(idx + 1).padStart(2, '0')}</span>
            <h3>${escapeHtml(topic.title)}</h3>
          </div>
          <span class="topic-count">${tQuestions.length} вопр.</span>
        </div>
        <p class="topic-desc">${escapeHtml(topic.description)}</p>
        <div class="progress-bar-bg">
          <div class="progress-bar-fill" style="width: ${pct}%"></div>
        </div>
        <div class="topic-footer">
          <span class="topic-acc">Освоено: ${tCorrect.length} / ${tQuestions.length} (${pct}%)</span>
          <button class="btn btn-outline btn-sm">Тренировать</button>
        </div>
      `;
      card.querySelector('button').addEventListener('click', () => {
        startSession({
          mode: 'training',
          title: topic.shortTitle,
          questions: shuffle(tQuestions)
        });
      });
      grid.appendChild(card);
    });

    const histSection = document.getElementById('examHistorySection');
    const histList = document.getElementById('examHistoryList');
    if (state.examHistory.length > 0) {
      histSection.style.display = 'block';
      histList.innerHTML = '';
      state.examHistory.slice(-6).reverse().forEach((item) => {
        const div = document.createElement('div');
        div.className = 'history-item';
        div.innerHTML = `
          <div>
            <strong>${item.score} / ${item.total}</strong> (${item.pct}%)
            <div class="hint-text">${escapeHtml(item.date)}</div>
          </div>
          <span class="pill ${item.pct >= 60 ? 'pill-mode' : 'pill-type'}">${item.pct >= 60 ? 'Сдано' : 'Нужно повторить'}</span>
        `;
        histList.appendChild(div);
      });
    } else {
      histSection.style.display = 'none';
    }
  }

  // ---------- SESSION ENGINE ----------
  function buildExamQuestions() {
    // Ensure all 11 topics are represented proportionally in the 30-question exam
    const selected = [];
    const byTopic = {};
    DATA.topics.forEach((t) => {
      byTopic[t.id] = shuffle(DATA.questions.filter((q) => q.topic === t.id));
    });

    // Take at least 2 from each topic (22 questions)
    DATA.topics.forEach((t) => {
      const pool = byTopic[t.id];
      const take = Math.min(2, pool.length);
      for (let i = 0; i < take; i++) {
        selected.push(pool.shift());
      }
    });

    // Fill remaining up to EXAM_QUESTION_COUNT randomly from leftovers
    const remaining = shuffle(Object.values(byTopic).flat());
    while (selected.length < EXAM_QUESTION_COUNT && remaining.length > 0) {
      selected.push(remaining.shift());
    }
    return shuffle(selected);
  }

  function getRemainingSec() {
    if (!session || session.mode !== 'exam') return 0;
    return Math.max(0, Math.ceil((session.endsAt - Date.now()) / 1000));
  }

  function setupSessionUI() {
    if (!session) return;
    stopTimer();
    document.getElementById('navQuizTab').style.display = 'inline-flex';
    document.getElementById('quizModeBadge').textContent =
      session.mode === 'exam' ? 'Экзамен' : session.mode === 'mistakes' ? 'Работа над ошибками' : 'Тренировка';
    document.getElementById('quizSubtitle').textContent = session.title;

    const timerBox = document.getElementById('timerBox');
    if (session.mode === 'exam') {
      timerBox.style.display = 'block';
      const updateTimer = () => {
        if (!session) return;
        const rem = getRemainingSec();
        document.getElementById('timerText').textContent = formatTime(rem);
        timerBox.classList.toggle('danger', rem <= 180);
        if (rem <= 0) {
          stopTimer();
          finalizeSession(true);
        }
      };
      updateTimer();
      timerInterval = setInterval(updateTimer, 500);
    } else {
      timerBox.style.display = 'none';
    }
  }

  function startSession({ mode, title, questions }) {
    if (!questions || questions.length === 0) {
      alert('Нет доступных вопросов для выбранного режима.');
      return;
    }

    stopTimer();
    const optionOrders = {};
    questions.forEach((q) => {
      if (q.type !== 'input' && Array.isArray(q.options)) {
        optionOrders[q.id] = shuffle(q.options.map((_, i) => i));
      }
    });

    session = {
      mode, // 'training' | 'exam' | 'mistakes'
      title,
      questions,
      optionOrders,
      index: 0,
      answers: {}, // qId -> answer (original option indices)
      checked: {}, // qId -> boolean (training/mistakes instant check)
      endsAt: mode === 'exam' ? Date.now() + EXAM_DURATION_SEC * 1000 : 0,
      startedAt: Date.now()
    };

    setupSessionUI();
    saveSession();
    showView('quiz');
    renderQuestion();
  }

  function stopTimer() {
    if (timerInterval) {
      clearInterval(timerInterval);
      timerInterval = null;
    }
  }

  function renderQuestionNav() {
    const nav = document.getElementById('questionNav');
    nav.innerHTML = '';
    session.questions.forEach((q, idx) => {
      const btn = document.createElement('button');
      btn.className = 'q-nav-pill';
      btn.textContent = String(idx + 1);

      if (idx === session.index) btn.classList.add('current');

      if (session.checked[q.id]) {
        const ok = isAnswerCorrect(q, session.answers[q.id]);
        btn.classList.add(ok ? 'correct' : 'wrong');
      } else if (hasUserAnswered(q, session.answers[q.id])) {
        btn.classList.add('answered');
      }

      btn.addEventListener('click', () => {
        session.index = idx;
        saveSession();
        renderQuestion();
      });
      nav.appendChild(btn);
    });
  }

  function renderQuestion() {
    if (!session) return;
    renderQuestionNav();

    const q = session.questions[session.index];
    const topic = getTopicById(q.topic);
    const isChecked = !!session.checked[q.id];
    const userAns = session.answers[q.id];

    document.getElementById('qNumber').textContent = `Вопрос ${session.index + 1} из ${session.questions.length}`;
    document.getElementById('qTopicBadge').textContent = topic.shortTitle;
    document.getElementById('qTypeBadge').textContent =
      q.type === 'single' ? 'Одиночный выбор' : q.type === 'multiple' ? 'Множественный выбор' : 'Ввод ответа';
    document.getElementById('qSourceBadge').textContent = q.sourceLabel;
    document.getElementById('qPrompt').textContent = q.prompt;

    // Code block
    const codeWrap = document.getElementById('qCodeWrapper');
    if (q.code && q.code.trim()) {
      codeWrap.style.display = 'block';
      document.getElementById('qCode').innerHTML = highlightJava(q.code);
    } else {
      codeWrap.style.display = 'none';
    }

    // Options or input
    const optList = document.getElementById('qOptions');
    const inputBox = document.getElementById('qInputBox');
    const textInput = document.getElementById('qTextInput');
    optList.innerHTML = '';

    if (q.type === 'input') {
      optList.style.display = 'none';
      inputBox.style.display = 'block';
      textInput.value = typeof userAns === 'string' ? userAns : '';
      textInput.placeholder = q.placeholder || 'Введите ответ';
      textInput.disabled = isChecked;
    } else {
      optList.style.display = 'flex';
      inputBox.style.display = 'none';

      const order = (session.optionOrders && session.optionOrders[q.id]) || q.options.map((_, i) => i);

      order.forEach((origIdx, displayIdx) => {
        const optText = q.options[origIdx];
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'option-item';
        if (isChecked) btn.classList.add('disabled');

        const isSelected = q.type === 'single'
          ? userAns === origIdx
          : Array.isArray(userAns) && userAns.includes(origIdx);

        if (isSelected) btn.classList.add('selected');

        if (isChecked) {
          const isOptCorrect = q.type === 'single'
            ? q.correct === origIdx
            : q.correct.includes(origIdx);
          if (isSelected && isOptCorrect) {
            btn.classList.add('correct');
          } else if (isSelected && !isOptCorrect) {
            btn.classList.add('wrong');
          } else if (!isSelected && isOptCorrect) {
            btn.classList.add('missed');
          }
        }

        const markerType = q.type === 'single' ? 'radio' : 'checkbox';
        const markerSymbol = isSelected ? (q.type === 'single' ? '●' : '✓') : '';
        const textHtml = isCodeLikeOption(optText)
          ? `<code>${escapeHtml(optText)}</code>`
          : escapeHtml(optText);
        const kbdHtml = displayIdx < 9 ? `<span class="option-kbd">${displayIdx + 1}</span>` : '';

        btn.innerHTML = `
          <span class="option-marker ${markerType}">${markerSymbol}</span>
          <span class="option-text">${textHtml}</span>
          ${kbdHtml}
        `;

        if (!isChecked) {
          btn.addEventListener('click', () => selectOption(q, origIdx));
        }
        optList.appendChild(btn);
      });
    }

    // Feedback box
    const fb = document.getElementById('qFeedback');
    if (isChecked) {
      const ok = isAnswerCorrect(q, userAns);
      fb.style.display = 'block';
      fb.className = `feedback-box ${ok ? 'ok' : 'bad'}`;
      fb.innerHTML = `
        <div class="feedback-title">${ok ? 'Верно' : 'Неверно'}</div>
        ${!ok ? `<div style="margin-bottom:6px;"><strong>Правильный ответ:</strong> <code>${escapeHtml(formatCorrectText(q))}</code></div>` : ''}
        <div class="feedback-exp">${escapeHtml(q.explanation)}</div>
      `;
    } else {
      fb.style.display = 'none';
    }

    // Footer buttons
    document.getElementById('prevQuestionBtn').disabled = session.index === 0;
    const isLast = session.index === session.questions.length - 1;
    const nextBtn = document.getElementById('nextQuestionBtn');
    nextBtn.textContent = isLast ? 'К итогам →' : 'Далее →';

    const checkBtn = document.getElementById('checkOrSaveBtn');
    if (session.mode === 'exam') {
      checkBtn.style.display = 'none';
    } else {
      checkBtn.style.display = isChecked ? 'none' : 'inline-flex';
    }

    document.getElementById('finishQuizBtn').textContent =
      session.mode === 'exam' ? 'Сдать экзамен' : 'Завершить';
  }

  function selectOption(q, origIdx) {
    if (!session || session.checked[q.id]) return;
    if (q.type === 'single') {
      session.answers[q.id] = origIdx;
    } else {
      const cur = Array.isArray(session.answers[q.id]) ? session.answers[q.id].slice() : [];
      const pos = cur.indexOf(origIdx);
      if (pos >= 0) cur.splice(pos, 1);
      else cur.push(origIdx);
      session.answers[q.id] = cur;
    }
    saveSession();
    renderQuestion();
  }

  function checkCurrentQuestion() {
    if (!session || session.mode === 'exam') return;
    const q = session.questions[session.index];
    if (session.checked[q.id]) return;

    if (!hasUserAnswered(q, session.answers[q.id])) {
      alert('Выберите или введите ответ перед проверкой.');
      return;
    }

    const ok = isAnswerCorrect(q, session.answers[q.id]);
    session.checked[q.id] = true;
    recordQuestionResult(q.id, ok);
    saveSession();
    renderQuestion();
  }

  function recordQuestionResult(qId, ok) {
    const prev = state.solved[qId] || { correct: false, attempts: 0 };
    state.solved[qId] = { correct: ok, attempts: prev.attempts + 1 };

    const mIdx = state.mistakes.indexOf(qId);
    if (ok && mIdx >= 0) {
      state.mistakes.splice(mIdx, 1);
    } else if (!ok && mIdx < 0) {
      state.mistakes.push(qId);
    }
    saveState();
    document.getElementById('mistakesBadge').textContent = String(state.mistakes.length);
  }

  function finalizeSession(autoTimedOut = false) {
    if (!session) return;

    if (session.mode === 'exam' && !autoTimedOut) {
      const unanswered = session.questions.filter((q) => !hasUserAnswered(q, session.answers[q.id])).length;
      if (unanswered > 0) {
        const proceed = confirm(`Осталось вопросов без ответа: ${unanswered}. Вы уверены, что хотите сдать экзамен?`);
        if (!proceed) return;
      }
    }

    stopTimer();
    const elapsedSec = Math.min(EXAM_DURATION_SEC, Math.max(0, Math.round((Date.now() - session.startedAt) / 1000)));
    const finishedSession = session;
    session = null;
    saveSession();
    document.getElementById('navQuizTab').style.display = 'none';

    const items = finishedSession.questions.map((q) => {
      const userAns = finishedSession.answers[q.id];
      const answered = hasUserAnswered(q, userAns);
      const ok = isAnswerCorrect(q, userAns);

      // In exam mode record all; in training record answered ones
      if (finishedSession.mode === 'exam' || (answered && !finishedSession.checked[q.id])) {
        recordQuestionResult(q.id, ok);
      }
      return { question: q, userAns, answered, ok };
    });

    const total = items.length;
    const score = items.filter((it) => it.ok).length;
    const pct = total > 0 ? Math.round((score / total) * 100) : 0;

    if (finishedSession.mode === 'exam') {
      state.examHistory.push({
        date: new Date().toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'short' }),
        score,
        total,
        pct,
        durationSec: elapsedSec
      });
      saveState();
    }

    lastResults = {
      mode: finishedSession.mode,
      title: finishedSession.title,
      score,
      total,
      pct,
      items
    };

    renderResults('all');
    showView('results');
  }

  // ---------- RESULTS RENDER ----------
  function renderResults(filterMode) {
    if (!lastResults) return;
    const { mode, title, score, total, pct, items } = lastResults;
    const circleCls = pct >= 80 ? 'good' : pct >= 55 ? 'mid' : 'low';
    const verdict =
      pct >= 85 ? 'Отличная готовность к экзамену!' :
      pct >= 60 ? 'Хороший результат, стоит подтянуть слабые темы.' :
      'Рекомендуется повторить шпаргалку и прорешать ошибки.';

    const hero = document.getElementById('resultsHero');
    hero.innerHTML = `
      <div style="display:flex;align-items:center;gap:20px;flex-wrap:wrap;">
        <div class="score-circle ${circleCls}">
          <span class="score-pct">${pct}%</span>
          <span class="score-raw">${score} из ${total}</span>
        </div>
        <div>
          <h2 style="margin:0 0 6px;">${mode === 'exam' ? 'Итоги пробного экзамена' : 'Итоги тренировки'}: ${escapeHtml(title)}</h2>
          <p class="hint-text" style="font-size:15px;">${verdict}</p>
        </div>
      </div>
      <div style="display:flex;gap:10px;flex-wrap:wrap;">
        <button class="btn btn-primary" id="resRepeatWrongBtn" ${score === total ? 'disabled' : ''}>
          Повторить ошибки (${total - score})
        </button>
        <button class="btn btn-outline" id="resBackHomeBtn">На главную</button>
      </div>
    `;

    hero.querySelector('#resBackHomeBtn').addEventListener('click', () => showView('home'));
    hero.querySelector('#resRepeatWrongBtn').addEventListener('click', () => {
      const wrongQs = items.filter((it) => !it.ok).map((it) => it.question);
      startSession({
        mode: 'mistakes',
        title: 'Ошибки из последнего теста',
        questions: shuffle(wrongQs)
      });
    });

    // Breakdown by topic
    const bGrid = document.getElementById('resultsTopicBreakdown');
    bGrid.innerHTML = '';
    DATA.topics.forEach((topic) => {
      const tItems = items.filter((it) => it.question.topic === topic.id);
      if (tItems.length === 0) return;
      const tOk = tItems.filter((it) => it.ok).length;
      const tPct = Math.round((tOk / tItems.length) * 100);
      const card = document.createElement('div');
      card.className = 'breakdown-card';
      card.innerHTML = `
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;">
          <strong>${escapeHtml(topic.shortTitle)}</strong>
          <span>${tOk}/${tItems.length} (${tPct}%)</span>
        </div>
        <div class="progress-bar-bg">
          <div class="progress-bar-fill" style="width:${tPct}%;background:${tPct >= 70 ? 'var(--success)' : tPct >= 40 ? 'var(--accent)' : 'var(--danger)'}"></div>
        </div>
      `;
      bGrid.appendChild(card);
    });

    // Review list
    document.querySelectorAll('[data-review-filter]').forEach((b) => {
      b.classList.toggle('active', b.dataset.reviewFilter === filterMode);
    });

    const list = document.getElementById('resultsReviewList');
    list.innerHTML = '';
    const filtered = filterMode === 'wrong' ? items.filter((it) => !it.ok) : items;

    if (filtered.length === 0) {
      list.innerHTML = '<div class="empty-state">Ошибок нет — отличная работа!</div>';
      return;
    }

    filtered.forEach((it, i) => {
      const q = it.question;
      const card = document.createElement('div');
      card.className = `review-card ${it.ok ? 'is-correct' : 'is-wrong'}`;
      card.innerHTML = `
        <div class="q-top-row">
          <span class="q-number">${it.ok ? 'Верно' : 'Ошибка'} · #${i + 1}</span>
          <span class="pill">${escapeHtml(q.sourceLabel)}</span>
        </div>
        <div style="font-weight:600;margin-bottom:10px;">${escapeHtml(q.prompt)}</div>
        ${q.code ? `<pre class="code-block" style="border-radius:8px;margin-bottom:10px;"><code>${highlightJava(q.code)}</code></pre>` : ''}
        <div style="font-size:13.5px;margin-bottom:4px;">
          <strong>Ваш ответ:</strong> <code>${escapeHtml(formatAnswerText(q, it.userAns))}</code>
        </div>
        ${!it.ok ? `<div style="font-size:13.5px;margin-bottom:8px;color:var(--success);">
          <strong>Правильный ответ:</strong> <code>${escapeHtml(formatCorrectText(q))}</code>
        </div>` : ''}
        <div class="hint-text" style="font-size:13.5px;color:var(--text);">${escapeHtml(q.explanation)}</div>
      `;
      list.appendChild(card);
    });
  }

  // ---------- MISTAKES VIEW ----------
  function renderMistakesView() {
    const list = document.getElementById('mistakesList');
    const btn = document.getElementById('practiceMistakesBtn');
    const mistakeQs = state.mistakes
      .map((id) => DATA.questions.find((q) => q.id === id))
      .filter(Boolean);

    btn.disabled = mistakeQs.length === 0;
    list.innerHTML = '';

    if (mistakeQs.length === 0) {
      list.innerHTML = `
        <div class="empty-state">
          Пока нет сохранённых ошибок! Пройдите тренировку или пробный экзамен.
        </div>
      `;
      return;
    }

    mistakeQs.forEach((q) => {
      const topic = getTopicById(q.topic);
      const card = document.createElement('div');
      card.className = 'review-card is-wrong';
      card.innerHTML = `
        <div class="q-top-row">
          <span class="pill">${escapeHtml(topic.shortTitle)}</span>
          <span class="pill">${escapeHtml(q.sourceLabel)}</span>
        </div>
        <div style="font-weight:600;margin-bottom:8px;">${escapeHtml(q.prompt)}</div>
        ${q.code ? `<pre class="code-block" style="border-radius:8px;margin-bottom:10px;"><code>${highlightJava(q.code)}</code></pre>` : ''}
        <button type="button" class="btn btn-outline btn-sm spoiler-toggle-btn">Показать ответ и объяснение</button>
        <div class="spoiler-body" style="display:none;">
          <div style="font-size:13.5px;margin-bottom:6px;color:var(--success);">
            <strong>Правильный ответ:</strong> <code>${escapeHtml(formatCorrectText(q))}</code>
          </div>
          <div class="hint-text" style="color:var(--text);font-size:13.5px;">${escapeHtml(q.explanation)}</div>
        </div>
      `;
      const toggleBtn = card.querySelector('.spoiler-toggle-btn');
      const spoilerBody = card.querySelector('.spoiler-body');
      toggleBtn.addEventListener('click', () => {
        const hidden = spoilerBody.style.display === 'none';
        spoilerBody.style.display = hidden ? 'block' : 'none';
        toggleBtn.textContent = hidden ? 'Скрыть ответ' : 'Показать ответ и объяснение';
      });
      list.appendChild(card);
    });
  }

  // ---------- TOPICS CHEATSHEET VIEW ----------
  function renderTopicsStudyView() {
    const container = document.getElementById('topicsAccordion');
    container.innerHTML = '';

    DATA.topics.forEach((topic, idx) => {
      const card = document.createElement('div');
      card.className = 'study-card';
      const algoHtml = Array.isArray(topic.quickAlgo) && topic.quickAlgo.length
        ? `<div class="algo-box">
            <div class="study-subhead">Универсальный алгоритм: как решать любую задачу по теме</div>
            <ol class="algo-list">${topic.quickAlgo.map((s) => `<li>${escapeHtml(s)}</li>`).join('')}</ol>
          </div>`
        : '';
      const tableHtml = topic.cheatTable && Array.isArray(topic.cheatTable.rows)
        ? `<div class="cheat-table-box">
            <div class="study-subhead">${escapeHtml(topic.cheatTable.title)}</div>
            <div class="table-scroll">
              <table class="diff-table cheat-table">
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
          </div>`
        : '';
      const pointsHtml = topic.keyPoints.map((p) => `<li>${escapeHtml(p)}</li>`).join('');
      const guides = Array.isArray(topic.taskGuides) ? topic.taskGuides : [];
      const guidesHtml = guides.length
        ? `<details class="guides-details">
            <summary class="guides-summary">Типовые приёмы решения для новых задач (${guides.length})</summary>
            <div class="table-scroll">
              <table class="diff-table guides-table">
                <thead>
                  <tr>
                    <th>Тип задачи</th>
                    <th>Как решить любой вариант</th>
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
          </details>`
        : '';
      const qCount = DATA.questions.filter((q) => q.topic === topic.id).length;

      card.innerHTML = `
        <div class="study-card-header">
          <div style="display:flex;align-items:baseline;gap:10px;">
            <span class="topic-icon">${String(idx + 1).padStart(2, '0')}</span>
            <div>
              <div style="font-weight:600;font-size:15px;">${escapeHtml(topic.title)}</div>
              <div class="hint-text">${escapeHtml(topic.description)}</div>
            </div>
          </div>
          <button class="btn btn-outline btn-sm topic-train-btn">Тренировать (${qCount})</button>
        </div>
        <div class="study-card-body">
          ${algoHtml}
          ${tableHtml}
          <div class="study-subhead">Полная теория и краевые случаи компилятора</div>
          <ul>${pointsHtml}</ul>
          ${guidesHtml}
          ${topic.csDiff ? `<div class="cs-callout"><strong>Примечание:</strong> ${escapeHtml(topic.csDiff)}</div>` : ''}
        </div>
      `;

      card.querySelector('.topic-train-btn').addEventListener('click', (e) => {
        e.stopPropagation();
        const tQuestions = DATA.questions.filter((q) => q.topic === topic.id);
        startSession({
          mode: 'training',
          title: topic.shortTitle,
          questions: shuffle(tQuestions)
        });
      });

      container.appendChild(card);
    });
  }

  function renderQuestionSearch(query) {
    const resultsEl = document.getElementById('questionSearchResults');
    const countEl = document.getElementById('questionSearchCount');
    if (!resultsEl || !countEl) return;

    const qNorm = normalizeText(query);
    if (!qNorm) {
      resultsEl.innerHTML = '';
      countEl.textContent = '';
      return;
    }

    const matches = DATA.questions.filter((q) => {
      const hay = [
        q.prompt,
        q.code || '',
        q.explanation || '',
        q.sourceLabel || '',
        Array.isArray(q.options) ? q.options.join(' ') : ''
      ].join(' ').toLowerCase();
      return hay.includes(qNorm);
    });

    countEl.textContent = `Найдено: ${matches.length}`;
    resultsEl.innerHTML = '';

    if (matches.length === 0) {
      resultsEl.innerHTML = '<div class="empty-state">По вашему запросу ничего не найдено.</div>';
      return;
    }

    matches.slice(0, 20).forEach((q) => {
      const topic = getTopicById(q.topic);
      const card = document.createElement('div');
      card.className = 'review-card';
      card.innerHTML = `
        <div class="q-top-row">
          <span class="pill">${escapeHtml(topic.shortTitle)}</span>
          <span class="pill">${escapeHtml(q.sourceLabel)}</span>
        </div>
        <div style="font-weight:600;margin-bottom:8px;">${escapeHtml(q.prompt)}</div>
        ${q.code ? `<pre class="code-block" style="border-radius:8px;margin-bottom:10px;"><code>${highlightJava(q.code)}</code></pre>` : ''}
        <button type="button" class="btn btn-outline btn-sm spoiler-toggle-btn">Показать ответ</button>
        <div class="spoiler-body" style="display:none;">
          <div style="font-size:13.5px;margin-bottom:6px;color:var(--success);">
            <strong>Правильный ответ:</strong> <code>${escapeHtml(formatCorrectText(q))}</code>
          </div>
          <div class="hint-text" style="color:var(--text);font-size:13.5px;">${escapeHtml(q.explanation)}</div>
        </div>
      `;
      const btn = card.querySelector('.spoiler-toggle-btn');
      const body = card.querySelector('.spoiler-body');
      btn.addEventListener('click', () => {
        const hidden = body.style.display === 'none';
        body.style.display = hidden ? 'block' : 'none';
        btn.textContent = hidden ? 'Скрыть ответ' : 'Показать ответ';
      });
      resultsEl.appendChild(card);
    });
  }

  // ---------- EVENT WIRING ----------
  function initEvents() {
    const brandBtn = document.getElementById('brandBtn');
    brandBtn.addEventListener('click', () => showView('home'));
    brandBtn.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        showView('home');
      }
    });

    document.querySelectorAll('.nav-tab').forEach((tab) => {
      tab.addEventListener('click', () => showView(tab.dataset.view));
    });

    document.getElementById('themeToggle').addEventListener('click', () => {
      state.theme = state.theme === 'dark' ? 'light' : 'dark';
      applyTheme();
      saveState();
    });

    document.getElementById('resetProgressBtn').addEventListener('click', () => {
      if (confirm('Сбросить всю статистику, историю экзаменов и список ошибок?')) {
        const theme = state.theme;
        state = defaultState();
        state.theme = theme;
        saveState();
        renderHome();
        renderMistakesView();
      }
    });

    document.getElementById('startExamBtn').addEventListener('click', () => {
      startSession({
        mode: 'exam',
        title: 'Симуляция экзамена (30 вопросов)',
        questions: buildExamQuestions()
      });
    });

    document.getElementById('startAllTrainingBtn').addEventListener('click', () => {
      startSession({
        mode: 'training',
        title: 'Все темы',
        questions: shuffle(DATA.questions)
      });
    });

    document.getElementById('startUnlearnedBtn').addEventListener('click', () => {
      const unlearned = DATA.questions.filter((q) => !state.solved[q.id] || !state.solved[q.id].correct);
      if (unlearned.length === 0) {
        alert('Все вопросы уже освоены!');
        return;
      }
      startSession({
        mode: 'training',
        title: `Неизученные вопросы (${unlearned.length})`,
        questions: shuffle(unlearned)
      });
    });

    document.querySelectorAll('[data-start-source]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const src = btn.dataset.startSource;
        let qs = [];
        let title = '';
        if (src === 'tests') {
          qs = DATA.questions.filter((q) =>
            q.source === 'test1' || q.source === 'test2' || q.source === 'test3' || q.source === 'moodle'
          );
          title = 'Тесты курса (Тест 1–3 и Moodle)';
        } else if (src === 'manual') {
          qs = DATA.questions.filter((q) => q.source === 'manual');
          title = 'Графика и методички (PDF)';
        } else {
          qs = DATA.questions.filter((q) => q.source === 'cs_adapted');
          title = 'Адаптация экзамена C# → Java';
        }
        startSession({
          mode: 'training',
          title,
          questions: shuffle(qs)
        });
      });
    });

    const openMistakesQuiz = () => {
      const mistakeQs = state.mistakes
        .map((id) => DATA.questions.find((q) => q.id === id))
        .filter(Boolean);
      if (mistakeQs.length === 0) {
        showView('mistakes');
        return;
      }
      startSession({
        mode: 'mistakes',
        title: 'Повторение ошибок',
        questions: shuffle(mistakeQs)
      });
    };

    document.getElementById('startMistakesQuickBtn').addEventListener('click', openMistakesQuiz);
    document.getElementById('practiceMistakesBtn').addEventListener('click', openMistakesQuiz);
    document.getElementById('goTopicsBtn').addEventListener('click', () => showView('topics'));

    // Quiz controls
    document.getElementById('qTextInput').addEventListener('input', (e) => {
      if (!session) return;
      const q = session.questions[session.index];
      session.answers[q.id] = e.target.value;
      saveSession();
      renderQuestionNav();
    });

    document.getElementById('qTextInput').addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' || !session) return;
      e.preventDefault();
      const q = session.questions[session.index];
      if (session.mode === 'exam' || session.checked[q.id]) {
        document.getElementById('nextQuestionBtn').click();
      } else {
        checkCurrentQuestion();
      }
    });

    document.getElementById('checkOrSaveBtn').addEventListener('click', checkCurrentQuestion);

    document.getElementById('prevQuestionBtn').addEventListener('click', () => {
      if (session && session.index > 0) {
        session.index--;
        saveSession();
        renderQuestion();
      }
    });

    document.getElementById('nextQuestionBtn').addEventListener('click', () => {
      if (!session) return;
      if (session.index < session.questions.length - 1) {
        session.index++;
        saveSession();
        renderQuestion();
      } else {
        finalizeSession(false);
      }
    });

    document.getElementById('finishQuizBtn').addEventListener('click', () => finalizeSession(false));

    document.getElementById('copyCodeBtn').addEventListener('click', () => {
      if (!session) return;
      const q = session.questions[session.index];
      if (q.code) {
        copyToClipboard(q.code).then(() => {
          const btn = document.getElementById('copyCodeBtn');
          btn.textContent = 'Скопировано!';
          setTimeout(() => { btn.textContent = 'Копировать'; }, 1200);
        }).catch(() => {});
      }
    });

    document.getElementById('questionSearchInput').addEventListener('input', (e) => {
      renderQuestionSearch(e.target.value);
    });

    document.addEventListener('keydown', (e) => {
      const quizView = document.getElementById('view-quiz');
      if (!session || !quizView || !quizView.classList.contains('active')) return;
      const activeTag = document.activeElement ? document.activeElement.tagName : '';
      if (activeTag === 'INPUT' || activeTag === 'TEXTAREA') return;

      const q = session.questions[session.index];
      if (e.key >= '1' && e.key <= '9' && q.type !== 'input' && !session.checked[q.id]) {
        const displayIdx = Number(e.key) - 1;
        const order = (session.optionOrders && session.optionOrders[q.id]) || q.options.map((_, i) => i);
        if (displayIdx < order.length) {
          e.preventDefault();
          selectOption(q, order[displayIdx]);
        }
      } else if (e.key === 'Enter') {
        e.preventDefault();
        if (session.mode === 'exam' || session.checked[q.id]) {
          document.getElementById('nextQuestionBtn').click();
        } else if (hasUserAnswered(q, session.answers[q.id])) {
          checkCurrentQuestion();
        }
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        document.getElementById('prevQuestionBtn').click();
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        document.getElementById('nextQuestionBtn').click();
      }
    });

    document.querySelectorAll('[data-review-filter]').forEach((btn) => {
      btn.addEventListener('click', () => {
        renderResults(btn.dataset.reviewFilter);
      });
    });
  }

  // ---------- INIT ----------
  applyTheme();
  initEvents();
  renderHome();
  restoreSession();
})();
