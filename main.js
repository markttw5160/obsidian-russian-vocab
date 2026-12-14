/* 俄语单词 — Obsidian 插件
 * 与俄语单词空间（e-yu-dan-ci）同一套设计、同一份词表：
 * 混池抽背（不分年级）/ 双语卡片（中文打底＋俄语释义＋3 例句轮换）/
 * 间隔重复 1-3-7-14-30-60 天（忘了/有点难/认识）/ 句中填空 / 看中文默写俄语
 * 没过关的词自动写入仓库文件（默认「俄语-未过关单词.md」），供 dsh 读取
 * 词表：1,404 词（七年级至必修三），用法与词形注释 1404/1404
 */
'use strict';

const { Plugin, ItemView, Notice, Setting, PluginSettingTab, Modal } = require('obsidian');

const VIEW_TYPE = 'russian-vocab-view';
const MODES = {
  review: '俄译中',
  choice: '中译俄',
  cloze: '句中选词',
  typing: '拼写',
};
const PROGRESS_FORMAT = 'russian-vocab-progress';
const SRS_INTERVALS = [1, 3, 7, 14, 30, 60]; // 天，srsStage 0..5 对应
const DEFAULT_SETTINGS = {
  failedFilePath: '俄语-未过关单词.md',
  dailyNew: 10,
};

/* ---------------- 纯函数（无 Obsidian 依赖，可单测） ---------------- */

// 去掉重音符号、统一小写：ма́ма 和 мама 视为同一答案
// 只去重音符 U+0301：й（и＋U+0306）和 ё 必须保留，мой/мои、е/ё 是不同的词
function normalizeAnswer(s) {
  return (s || '')
    .normalize('NFD')
    .replace(/[\u0301]/g, '')
    .normalize('NFC')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function answersEqual(userInput, correct) {
  return normalizeAnswer(userInput) === normalizeAnswer(correct);
}

// 词条原形：去掉括号里的附加形式和尾巴标点，只留第一个形
// "бе́лый, -ая, -ое; -ые"→"бе́лый"；"дочь（до́чери）"→"дочь"；"находи́ть / найти́"→"находи́ть"
function baseForm(ru) {
  const s = String(ru || '').replace(/[（(][^）)]*[）)]/g, '');
  const first = s.split(/[,;/]/)[0].trim();
  return first.replace(/^[^А-Яа-яЁё]+|[^А-Яа-яЁё\u0301]+$/g, '');
}

// 体对偶的完成体：aspectPair 取最后一部分（"отстава́ть — отста́ть"→"отста́ть"）；
// 没填 aspectPair 时从 russian 里 "//" 后面取
function pairForm(word) {
  const ap = String((word && word.aspectPair) || '').trim();
  if (ap) {
    const parts = ap.split(/[—–\-/]/);
    return cleanToken(parts[parts.length - 1].trim());
  }
  const ru = String((word && word.russian) || '');
  if (ru.indexOf('//') >= 0) {
    return cleanToken(ru.split('//')[1].split(/[,;/]/)[0].trim());
  }
  return '';
}

// 去掉词首尾的非字母（标点、括号等），保留词本身
function cleanToken(tok) {
  return String(tok || '').replace(/^[^A-Za-zА-Яа-яЁё]+|[^A-Za-zА-Яа-яЁё\u0301]+$/g, '');
}

// 本地日期 YYYY-MM-DD
function todayStr(date) {
  const d = date || new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return y + '-' + m + '-' + day;
}

function addDays(dateStr, n) {
  const d = new Date(dateStr + 'T12:00:00');
  d.setDate(d.getDate() + n);
  return todayStr(d);
}

// 洗牌（Fisher-Yates），返回新数组
function shuffle(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    const t = a[i]; a[i] = a[j]; a[j] = t;
  }
  return a;
}

// 词干：去掉词尾的元音/软音符号/й（мама→мам，книгу→книг，белую→бел）；
// 剩 2 个字母就停手，免得 май/мы 这类短词被剥光
function stemOf(norm) {
  let s = norm;
  while (s.length > 2 && 'аеёиоуыэюяьй'.indexOf(s[s.length - 1]) >= 0) s = s.slice(0, -1);
  return s;
}

// 一个词形算不算目标词：原形相同，或词干相同，或以词干开头且只多 1-2 个字母
// （变格变位多半只换词尾：мама→мамы，биолог→биологом，комната→комнате）
function tokMatches(tokNorm, formNorm) {
  if (!tokNorm || !formNorm) return false;
  if (tokNorm === formNorm) return true;
  const fs = stemOf(formNorm);
  const ts = stemOf(tokNorm);
  if (fs.length >= 2 && ts.length >= 2 && ts === fs) return true;
  if (fs.length >= 2 && tokNorm.indexOf(fs) === 0 && tokNorm.length - fs.length <= 2) return true;
  return false;
}

// 从用法注释里造一句填空：用法形如 "中文说明：俄语短语；如 俄语短语；搭配 俄语短语"
// 在每段里找俄语短语，把与原形（或体对偶完成体）相符的词用 ______ 盖住
// 返回 { sentence, hint, answer, options }，造不出返回 null
function makeCloze(word, allWords) {
  const forms = [];
  const b = baseForm(word.russian);
  if (b) forms.push(b);
  const pf = pairForm(word);
  if (pf && pf !== b) forms.push(pf);
  if (forms.length === 0) return null;
  const formsNorm = forms.map((f) => normalizeAnswer(f));
  const ruRe = /[А-Яа-яЁё\u0301]+(?:-[А-Яа-яЁё\u0301]+)?(?:\s+[А-Яа-яЁё\u0301]+(?:-[А-Яа-яЁё\u0301]+)?)*/g;
  const segments = [word.exampleRu, word.example2Ru, word.example3Ru, ...String(word.usageNotes || '').split(/[；;]/)].filter(Boolean);
  for (const seg of segments) {
    const phrases = seg.match(ruRe) || [];
    for (const phrase of phrases) {
      const wordsOnly = phrase.split(/\s+/);
      const toks = wordsOnly.map((t) => cleanToken(t));
      const toksNorm = toks.map((t) => normalizeAnswer(t));
      for (let fi = 0; fi < forms.length; fi++) {
        const formWords = formsNorm[fi].split(/\s+/).filter(Boolean);
        for (let i = 0; i + formWords.length <= toksNorm.length; i++) {
          let ok = true;
          for (let j = 0; j < formWords.length; j++) {
            if (!tokMatches(toksNorm[i + j], formWords[j])) { ok = false; break; }
          }
          if (!ok) continue;
          const masked = wordsOnly.slice();
          for (let j = 0; j < formWords.length; j++) {
            const w = wordsOnly[i + j];
            masked[i + j] = w.replace(cleanToken(w), '______');
          }
          const sentence = seg.replace(phrase, masked.join(' '));
          const observed = wordsOnly.slice(i, i + formWords.length).map(cleanToken).join(' ');
          let hint = seg.replace(phrase, '').replace(/[：:，、；;]/g, '').replace(/如|搭配|例如/g, '').trim();
          if (!hint) hint = '（看句意选词）';
          const options = [forms[fi]];
          const pool = shuffle(allWords.filter((w) => w !== word && (w.pos || '') === (word.pos || '')));
          for (const w of pool) {
            if (options.length >= 4) break;
            const ob = baseForm(w.russian);
            if (ob && options.indexOf(ob) < 0) options.push(ob);
          }
          if (options.length < 4) {
            for (const w of shuffle(allWords)) {
              if (options.length >= 4) break;
              const ob = baseForm(w.russian);
              if (ob && options.indexOf(ob) < 0) options.push(ob);
            }
          }
          if (options.length < 2) continue;
          return { sentence, hint, answer: forms[fi], observed, options: shuffle(options),
            source: segments.indexOf(seg) < [word.exampleRu, word.example2Ru, word.example3Ru].filter(Boolean).length ? '词表例句' : '词表用法短语' };
        }
      }
    }
  }
  return null;
}

// 生成 dsh 可读的未过关单词 Markdown
// entries: [{ ru, zh, pos, usage, book, lesson, fails, next }]
function buildFailedMarkdown(entries, updatedAt) {
  const lines = [];
  lines.push('# 俄语未过关单词');
  lines.push('');
  lines.push('> 由 Obsidian「俄语单词」插件自动生成，dsh 可直接读取。共 ' + entries.length + ' 个词，最后更新：' + updatedAt + '。');
  lines.push('');
  lines.push('| 俄语 | 中文 | 词性 | 用法 | 出处 | 失败次数 | 下次复习 |');
  lines.push('|---|---|---|---|---|---|---|');
  const esc = (v) => String(v == null ? '' : v).replace(/\|/g, '｜').replace(/\n/g, ' ');
  for (const e of entries) {
    lines.push('| ' + esc(e.ru) + ' | ' + esc(e.zh) + ' | ' + esc(e.pos) + ' | ' + esc(e.usage) + ' | ' + esc(e.book) + '·第' + e.lesson + '课 | ' + e.fails + ' | ' + esc(e.next || '') + ' |');
  }
  lines.push('');
  lines.push('没过关 = 失败过且还没有连续答对 2 次；连续答对 2 次后自动从本表移出。');
  lines.push('');
  return lines.join('\n');
}

// 没过关判定：失败过，且当前阶段 < 2（需要连续答对 2 次才算过关）；已掌握的不算
function isFailed(state) {
  return !!state && state.status !== 'mastered' && (state.lapses || 0) > 0
    && (state.streak ?? Math.min(2, state.stage || 0)) < 2;
}

function identity(word) {
  return [normalizeAnswer(word.russian), word.chinese, word.book, word.lesson].join('\u001f');
}

function emptyState() {
  return { stage: 0, intervalDays: 0, next: null, reviews: 0, lapses: 0, status: 'new', lastFail: null };
}

function stateRecord(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const state = { ...emptyState(), ...value };
  if (!['new', 'learning', 'mastered'].includes(state.status)) return null;
  for (const key of ['stage', 'intervalDays', 'reviews', 'lapses', 'updatedAt', 'streak']) {
    if (state[key] != null && (!Number.isFinite(state[key]) || state[key] < 0)) return null;
  }
  if (state.next && (typeof state.next !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(state.next))) return null;
  if (state.events != null) {
    if (!Array.isArray(state.events)) return null;
    const seen = new Set();
    state.events = state.events.filter((event) => {
      if (!event || typeof event.id !== 'string' || seen.has(event.id) || !Object.hasOwn(MODES, event.mode)
        || !Number.isFinite(event.at) || typeof event.correct !== 'boolean') return false;
      seen.add(event.id);
      return true;
    });
  }
  return state;
}

function mergeState(local, imported) {
  if (!local) return imported;
  const latest = (imported.updatedAt || 0) > (local.updatedAt || 0) ? imported : local;
  const events = new Map([...(local.events || []), ...(imported.events || [])].map((event) => [event.id, event]));
  const merged = { ...local, ...imported, ...latest,
    reviews: Math.max(local.reviews, imported.reviews), lapses: Math.max(local.lapses, imported.lapses) };
  if (events.size) merged.events = [...events.values()].sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
  return merged;
}

/* ---------------- 插件主体 ---------------- */

class RussianVocabPlugin extends Plugin {
  async onload() {
    const saved = (await this.loadData()) || {};
    this.settings = {
      failedFilePath: typeof saved.failedFilePath === 'string' ? saved.failedFilePath : DEFAULT_SETTINGS.failedFilePath,
      dailyNew: Number.isSafeInteger(saved.dailyNew) && saved.dailyNew > 0 ? saved.dailyNew : DEFAULT_SETTINGS.dailyNew,
    };
    this.states = saved.states || {};
    this.unmatched = Array.isArray(saved.unmatched) ? saved.unmatched : [];
    this.words = [];
    this.lessons = [];
    await this.loadWords();
    if (this.words.length) {
      this.lastBackup = saved.lastBackup || '';
      if (!saved.progressVersion && Object.keys(this.states).length) {
        await this.writeBackup('before-upgrade.json', this.exportProgress());
      }
      for (const state of Object.values(this.states)) {
        if (state?.status === 'mastered' && !state.next) state.next = addDays(todayStr(), SRS_INTERVALS.at(-1));
      }
      await this.ensureDailyBackup().catch(() => new Notice('俄语进度自动备份失败'));
      if (!saved.progressVersion) await this.saveSettings();
      this.registerInterval(window.setInterval(() => this.ensureDailyBackup().catch(() => {
        new Notice('俄语进度自动备份失败');
      }), 60000));
    }
    this.registerView(VIEW_TYPE, (leaf) => new VocabView(leaf, this));
    this.addRibbonIcon('languages', '俄语单词', () => this.activateView());
    this.addCommand({ id: 'open-view', name: '打开背词面板', callback: () => this.activateView() });
    this.addCommand({ id: 'review-today', name: '今日复习（俄译中）', callback: () => this.activateView('review') });
    this.addCommand({ id: 'random-flashcard', name: '随机抽背', callback: () => this.activateView('flashcard') });
    this.addCommand({ id: 'meaning-choice', name: '中译俄选择题', callback: () => this.activateView('choice') });
    this.addCommand({ id: 'cloze-quiz', name: '句中选词', callback: () => this.activateView('cloze') });
    this.addCommand({ id: 'typing-quiz', name: '俄语拼写', callback: () => this.activateView('typing') });
    this.addCommand({ id: 'export-progress', name: '导出进度 JSON', callback: () => this.downloadProgress() });
    this.addCommand({ id: 'import-progress', name: '导入进度 JSON', callback: () => this.pickProgress() });
    this.addCommand({ id: 'word-history', name: '查找词与练习历史', callback: () => this.searchProgress() });
    this.addCommand({ id: 'print-failed', name: '生成打印词表', callback: () => this.printFailed() });
    this.addCommand({ id: 'export-failed', name: '导出未过关单词', callback: async () => {
      if (await this.writeFailedFile()) new Notice('未过关单词已写入 ' + this.settings.failedFilePath);
    } });
    this.addSettingTab(new VocabSettingTab(this.app, this));
  }

  saveSettings() {
    const data = JSON.parse(JSON.stringify({ ...this.settings, states: this.states, unmatched: this.unmatched,
      lastBackup: this.lastBackup, progressVersion: 2 }));
    const save = (this._save || Promise.resolve()).catch(() => {}).then(() => this.saveData(data));
    this._save = save;
    return save;
  }

  exportProgress() {
    const entries = [];
    for (const [index, state] of Object.entries(this.states)) {
      const word = this.words[Number(index)];
      entries.push({ key: word ? identity(word) : '', index: Number(index), state });
    }
    return JSON.parse(JSON.stringify({ format: PROGRESS_FORMAT, version: 2, entries, unmatched: this.unmatched }));
  }

  importPlan(data) {
    const records = [];
    const legacy = !data?.format && data?.states && typeof data.states === 'object' && !Array.isArray(data.states);
    if (legacy) {
      for (const [index, state] of Object.entries(data.states)) records.push({ index: Number(index), state });
    } else if (data?.format === PROGRESS_FORMAT && data.version === 2 && Array.isArray(data.entries)) {
      records.push(...data.entries);
      if (Array.isArray(data.unmatched)) records.push(...data.unmatched);
    } else { throw new Error('请选择俄语单词进度 JSON 或旧版 data.json'); }
    const byKey = new Map(this.words.map((word, index) => [identity(word), index]));
    const states = {};
    const matched = new Set();
    const unmatched = new Map();
    for (const record of records) {
      const state = stateRecord(record?.state);
      const index = legacy ? record?.index : byKey.get(record?.key);
      if (!state || !Number.isSafeInteger(index) || !this.words[index]) {
        if (!record || typeof record !== 'object') continue;
        const key = record.key || 'index:' + record.index;
        const existing = unmatched.get(key);
        unmatched.set(key, existing?.state && state ? { ...record, state: mergeState(existing.state, state) } : record);
        continue;
      }
      if (state.status === 'mastered' && !state.next) state.next = addDays(todayStr(), SRS_INTERVALS.at(-1));
      matched.add(index);
      states[index] = mergeState(states[index], state);
    }
    return { states, matched: matched.size, unmatched: [...unmatched.values()], legacy: !!legacy };
  }

  backupDir() { return this.manifest.dir + '/progress-backups'; }

  async writeBackup(name, data, overwrite = false) {
    const adapter = this.app.vault.adapter;
    const dir = this.backupDir();
    if (!await adapter.exists(dir)) {
      try { await adapter.mkdir(dir); } catch (error) { if (!await adapter.exists(dir)) throw error; }
    }
    const path = dir + '/' + name;
    if (overwrite || !await adapter.exists(path)) await adapter.write(path, JSON.stringify(data, null, 2));
  }

  ensureDailyBackup() {
    const day = todayStr();
    if (this.lastBackup === day || !this.words.length) return Promise.resolve();
    if (this._backup) return this._backup;
    this._backup = (async () => {
      await this.writeBackup(day + '.json', this.exportProgress());
      this.lastBackup = day;
      new Notice('已创建今天的俄语进度备份');
    })().finally(() => { this._backup = null; });
    return this._backup;
  }

  async transactionalProgress(nextStates, nextUnmatched) {
    const previous = this.states;
    const previousUnmatched = this.unmatched;
    this.states = nextStates;
    this.unmatched = nextUnmatched;
    try { await this.saveSettings(); } catch (error) {
      this.states = previous;
      this.unmatched = previousUnmatched;
      throw error;
    }
    await this.writeFailedFile();
  }

  async importProgress(plan, restore = false) {
    if (this._changing || !this.words.length) return false;
    this._changing = true;
    try {
      const next = restore ? plan.states : { ...this.states };
      const unmatched = new Map((restore ? [] : this.unmatched).map((record) => [record.key || 'index:' + record.index, record]));
      for (const record of plan.unmatched) unmatched.set(record.key || 'index:' + record.index, record);
      if (!restore) {
        for (const [index, state] of Object.entries(plan.states)) next[index] = mergeState(next[index], state);
      }
      const remaining = [...unmatched.values()];
      if (JSON.stringify(next) === JSON.stringify(this.states) && JSON.stringify(remaining) === JSON.stringify(this.unmatched)) {
        new Notice('进度已一致');
        return true;
      }
      await this.ensureDailyBackup();
      await this.writeBackup('before-import.json', this.exportProgress(), true);
      await this.transactionalProgress(next, remaining);
      this.refreshViews();
      new Notice(restore ? '已恢复备份进度' : '进度已合并，导入前快照已保留');
      return true;
    } catch {
      new Notice('进度保存失败，请重试');
      return false;
    } finally { this._changing = false; }
  }

  refreshViews() {
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) {
      if (leaf.view instanceof VocabView) leaf.view.startMode(leaf.view.mode);
    }
  }

  downloadProgress() {
    const blob = new Blob([JSON.stringify(this.exportProgress(), null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = '俄语单词进度-' + todayStr() + '.json';
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    new Notice('已生成进度 JSON');
  }

  pickProgress() {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.json,application/json';
    input.onchange = async () => {
      if (!input.files?.length) return;
      try { this.previewImport(JSON.parse(await input.files[0].text())); }
      catch (error) { new Notice('无法导入：' + error.message); }
    };
    input.click();
  }

  previewImport(data, restore = false) {
    if (!this.words.length) { new Notice('词表尚未加载'); return; }
    const plan = this.importPlan(data);
    const modal = new Modal(this.app);
    modal.setTitle(restore ? '恢复导入前的进度' : '预览进度导入');
    modal.contentEl.addClass('rv-dialog');
    modal.contentEl.createEl('p', { text: '匹配 ' + plan.matched + ' 词 · 未匹配 ' + plan.unmatched.length + ' 词。' });
    if (plan.legacy) modal.contentEl.createEl('p', { text: '旧备份按词表原始顺序匹配。请确认来自这份 1,404 词词表。' });
    modal.contentEl.createEl('p', { text: restore ? '恢复会替换当前练习记录，当前进度会另存快照。' : '已学习进度按最近更新合并。未匹配项随下次导出保留。' });
    const actions = modal.contentEl.createDiv({ cls: 'rv-btns' });
    actions.createEl('button', { text: '取消 · Esc' }).onclick = () => modal.close();
    const apply = actions.createEl('button', { cls: 'mod-cta', text: restore ? '恢复进度' : '确认导入' });
    apply.onclick = async () => {
      apply.disabled = true;
      if (await this.importProgress(plan, restore)) modal.close();
      else apply.disabled = false;
    };
    modal.open();
  }

  async rollbackImport() {
    try {
      const raw = await this.app.vault.adapter.read(this.backupDir() + '/before-import.json');
      this.previewImport(JSON.parse(raw), true);
    } catch { new Notice('没有可恢复的导入前快照'); }
  }

  async loadWords() {
    try {
      const raw = await this.app.vault.adapter.read(this.manifest.dir + '/words.json');
      const data = JSON.parse(raw);
      const list = Array.isArray(data) ? data : data.words;
      if (Array.isArray(list) && list.length > 0) {
        this.words = list;
        this.lessons = Array.isArray(data) ? [] : (data.lessons || []);
      } else {
        new Notice('俄语单词：词表为空');
      }
    } catch (e) {
      new Notice('俄语单词：词表加载失败（words.json 缺失或损坏）');
    }
  }

  async activateView(mode) {
    const leaves = this.app.workspace.getLeavesOfType(VIEW_TYPE);
    let leaf;
    if (leaves.length > 0) {
      leaf = leaves[0];
    } else {
      leaf = this.app.workspace.getRightLeaf(false);
      if (!leaf) return;
      await leaf.setViewState({ type: VIEW_TYPE, active: true });
    }
    await this.app.workspace.revealLeaf(leaf);
    if (leaf.view instanceof VocabView) leaf.view.startMode(mode || 'review');
  }

  /* -------- 学习状态 -------- */

  getState(index) { return this.states[index] || emptyState(); }

  nextDate(state) {
    return state.next || null;
  }

  isIntroduced(index) {
    const state = this.getState(index);
    return state.status !== 'new' || !!state.next || (state.reviews || 0) > 0 || (state.lapses || 0) > 0;
  }

  dueIndices() {
    const today = todayStr();
    return this.words.map((_, index) => index).filter((index) => {
      const next = this.nextDate(this.getState(index));
      return next && next <= today;
    });
  }

  newIndices(count) {
    const pool = [];
    for (let index = 0; index < this.words.length && pool.length < count; index++) {
      if (!this.isIntroduced(index)) pool.push(index);
    }
    return shuffle(pool);
  }

  reviewQueue() {
    return shuffle(this.dueIndices()).concat(this.newIndices(this.settings.dailyNew));
  }

  randomQueue(count) { return shuffle(this.words.map((_, index) => index)).slice(0, count); }

  quizQueue(count, mode) {
    const due = shuffle(this.dueIndices());
    const failed = shuffle(this.words.map((_, index) => index).filter((index) => isFailed(this.getState(index))));
    const introduced = shuffle(this.words.map((_, index) => index).filter((index) => this.isIntroduced(index)
      && this.getState(index).status !== 'mastered'));
    if (Object.hasOwn(MODES, mode)) {
      const priority = (index) => {
        const history = (this.getState(index).events || []).filter((event) => event.mode === mode).slice(-5);
        return history.length ? 1 + history.reduce((sum, event) => sum + Number(event.correct), 0) / history.length : 0;
      };
      introduced.sort((a, b) => priority(a) - priority(b));
    }
    return [...new Set([...due, ...failed, ...this.newIndices(count), ...introduced])].slice(0, count);
  }

  async updateWord(index, update) {
    if (this._changing || !this.words[index]) return false;
    this._changing = true;
    try {
      await this.ensureDailyBackup();
      const state = { ...this.getState(index) };
      update(state);
      state.updatedAt = Date.now();
      await this.transactionalProgress({ ...this.states, [index]: state }, this.unmatched);
      return true;
    } catch {
      new Notice('这次进度未能保存，请重试');
      return false;
    } finally { this._changing = false; }
  }

  grade(index, level, mode = 'review', response = '', expected = '') {
    return this.updateWord(index, (state) => {
      const day = todayStr();
      const at = Date.now();
      const correct = level === 'good';
      const first = !state.reviews;
      state.events = [...(state.events || []),
        { id: globalThis.crypto.randomUUID(), at, mode, correct, level, response, expected }];
      state.reviews = (state.reviews || 0) + 1;
      if (state.status === 'new' || !correct) state.status = 'learning';
      state.streak = correct ? (state.streak ?? Math.min(2, state.stage || 0)) + 1 : 0;
      if (level === 'again') {
        state.lapses = (state.lapses || 0) + 1;
        state.lastFail = day;
        state.stage = 0;
        state.intervalDays = 1;
      } else if (level === 'hard') {
        state.intervalDays = Math.max(1, state.intervalDays || 1);
      } else if (state.status === 'mastered') {
        state.intervalDays = SRS_INTERVALS.at(-1);
      } else {
        state.stage = first ? 0 : Math.min((state.stage || 0) + 1, SRS_INTERVALS.length - 1);
        state.intervalDays = SRS_INTERVALS[state.stage];
      }
      state.next = addDays(day, state.intervalDays);
    });
  }

  async setMastery(index, mastered) {
    return this.updateWord(index, (state) => {
      state.status = mastered ? 'mastered' : 'learning';
      state.next = addDays(todayStr(), mastered ? SRS_INTERVALS.at(-1) : 0);
      if (!mastered) {
        state.stage = 0;
        state.intervalDays = 0;
      }
    });
  }

  modeStats() {
    const stats = Object.fromEntries(Object.keys(MODES).map((mode) => [mode, { total: 0, correct: 0 }]));
    for (const state of Object.values(this.states)) {
      for (const event of state.events || []) {
        if (!Object.hasOwn(stats, event.mode)) continue;
        stats[event.mode].total++;
        if (event.correct) stats[event.mode].correct++;
      }
    }
    return stats;
  }

  searchProgress() {
    const modal = new Modal(this.app);
    modal.setTitle('查找词与练习历史');
    const body = modal.contentEl;
    body.addClass('rv-dialog');
    const input = body.createEl('input', { attr: { type: 'search', placeholder: '输入俄语或中文', 'aria-label': '搜索词条' } });
    const list = body.createDiv({ cls: 'rv-history-list' });
    const render = () => {
      list.empty();
      const query = normalizeAnswer(input.value);
      const words = this.words.map((word, index) => ({ word, index }));
      const filtered = query
        ? words.filter(({ word }) => normalizeAnswer(word.russian).includes(query) || word.chinese.includes(query))
        : words.filter(({ index }) => this.isIntroduced(index));
      if (!filtered.length) list.createEl('p', { text: query ? '没有匹配词条。' : '还没有练习记录，可搜索任意词条。' });
      for (const { word, index } of filtered.slice(0, 40)) {
        list.createEl('button', { text: word.russian + ' · ' + word.chinese }).onclick = () => {
          modal.close();
          this.showHistory(index);
        };
      }
    };
    input.oninput = render;
    render();
    modal.open();
  }

  showHistory(index, onUpdate = () => {}) {
    const modal = new Modal(this.app);
    const word = this.words[index];
    if (!word) return;
    modal.setTitle(word.russian + ' · ' + word.chinese);
    const draw = () => {
      const body = modal.contentEl;
      body.empty();
      body.addClass('rv-dialog');
      const state = this.getState(index);
      body.createEl('p', { text: '下次复习 ' + (this.nextDate(state) || '待开始') + ' · 累计 ' + state.reviews + ' 次' });
      const mastery = body.createEl('button', { text: state.status === 'mastered' ? '撤销掌握并加入今日队列' : '标为已掌握' });
      mastery.onclick = async () => {
        mastery.disabled = true;
        if (await this.setMastery(index, state.status !== 'mastered')) {
          onUpdate();
          new Notice('已更新该词的复习日期');
        }
        draw();
      };
      for (const [mode, title] of Object.entries(MODES)) {
        const events = (state.events || []).filter((event) => event.mode === mode).reverse();
        const details = body.createEl('details', { cls: 'rv-card' });
        details.createEl('summary', { text: title + ' · ' + events.filter((event) => event.correct).length + '/' + events.length });
        if (!events.length) details.createEl('p', { text: '还没有这个题型的记录。' });
        const list = details.createEl('ul');
        for (const event of events) list.createEl('li', { text: new Date(event.at).toLocaleString() + ' · '
          + (event.correct ? '正确' : event.level === 'hard' ? '部分回忆' : '未答对')
          + (event.response ? ' · ' + event.response : '') + (event.expected ? ' → ' + event.expected : '') });
      }
    };
    draw();
    modal.open();
  }

  async printFailed() {
    const entries = this.failedEntries();
    if (!entries.length) { new Notice('没有未过关词，可以先做一轮复习'); return; }
    try {
      const path = '俄语-未过关打印词表-' + todayStr();
      let filename = path + '.md';
      for (let suffix = 2; await this.app.vault.adapter.exists(filename); suffix++) filename = path + '-' + suffix + '.md';
      const content = buildFailedMarkdown(entries, todayStr());
      const file = await this.app.vault.create(filename, content);
      await this.app.workspace.getLeaf('tab').openFile(file);
      new Notice('打印词表已生成');
    } catch { new Notice('打印词表生成失败'); }
  }

  failedEntries() {
    const out = [];
    for (let i = 0; i < this.words.length; i++) {
      const s = this.states[i];
      if (isFailed(s)) {
        const w = this.words[i];
        out.push({ ru: w.russian, zh: w.chinese, pos: w.pos, usage: w.usageNotes, book: w.book, lesson: w.lesson, fails: s.lapses, next: s.next });
      }
    }
    out.sort((a, b) => (b.fails - a.fails) || String(a.next).localeCompare(String(b.next)));
    return out;
  }

  stats() {
    let introduced = 0, mastered = 0, learning = 0;
    for (let i = 0; i < this.words.length; i++) {
      const s = this.states[i];
      if (!s) continue;
      if (s.status === 'mastered') mastered++;
      else if (s.status === 'learning') learning++;
      if (this.isIntroduced(i)) introduced++;
    }
    return {
      total: this.words.length,
      introduced: introduced,
      learning: learning,
      mastered: mastered,
      failed: this.failedEntries().length,
      due: this.dueIndices().length,
    };
  }

  async writeFailedFile() {
    const path = (this.settings.failedFilePath || DEFAULT_SETTINGS.failedFilePath).trim();
    if (!path) return;
    const now = new Date();
    const stamp = todayStr(now) + ' ' + String(now.getHours()).padStart(2, '0') + ':' + String(now.getMinutes()).padStart(2, '0');
    const content = buildFailedMarkdown(this.failedEntries(), stamp);
    try {
      const file = this.app.vault.getAbstractFileByPath(path);
      if (file) {
        await this.app.vault.modify(file, content);
      } else {
        await this.app.vault.create(path, content);
      }
      return true;
    } catch {
      new Notice('俄语单词：写入未过关文件失败');
      return false;
    }
  }
}

/* ---------------- 背词面板（与空间同一套界面：混池卡片 + 小测） ---------------- */

class VocabView extends ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
    this.mode = 'review';
    this.queue = [];
    this.pos = 0;
    this.revealed = false;
    this.exampleIdx = 0;
    this.feedback = null; // { ok, text }
    this.answered = false;
    this.cloze = null;
  }

  getViewType() { return VIEW_TYPE; }
  getDisplayText() { return '俄语单词'; }
  getIcon() { return 'languages'; }

  async onOpen() {
    this.startMode('review');
  }

  async onClose() {
    this._speech?.cancel();
  }

  startMode(mode) {
    this.mode = mode || 'review';
    this.pos = 0;
    this.revealed = false;
    this.exampleIdx = 0;
    this.feedback = null;
    this.answered = false;
    if (this.mode === 'review') this.queue = this.plugin.reviewQueue();
    else if (this.mode === 'flashcard') this.queue = this.plugin.randomQueue(20);
    else if (this.mode === 'cloze') this.queue = this.buildClozeQueue(20);
    else this.queue = this.plugin.quizQueue(20, this.mode);
    this.cloze = null;
    this.render();
  }

  // 填空队列：只留能造出填空句的词，造好的句缓存起来，渲染时不再重算
  buildClozeQueue(n) {
    if (!this.clozeCache) this.clozeCache = {};
    const out = [];
    const candidates = this.plugin.quizQueue(80, 'cloze');
    for (const idx of candidates) {
      if (out.length >= n) break;
      if (this.clozeCache[idx] === undefined) {
        this.clozeCache[idx] = makeCloze(this.plugin.words[idx], this.plugin.words);
      }
      if (this.clozeCache[idx]) out.push(idx);
    }
    return out;
  }

  currentIndex() {
    return this.pos < this.queue.length ? this.queue[this.pos] : -1;
  }

  currentWord() {
    const idx = this.currentIndex();
    return idx >= 0 ? this.plugin.words[idx] : null;
  }

  nextCard() {
    this.pos++;
    this.revealed = false;
    this.exampleIdx = 0;
    this.feedback = null;
    this.answered = false;
    this.cloze = null;
    this.render();
  }

  el(tag, cls, text, parent) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    if (parent) parent.appendChild(e);
    return e;
  }

  render() {
    const container = this.contentEl;
    const hadFocus = container.contains(document.activeElement);
    container.empty();
    const wrap = this.el('div', 'rv-wrap', null, container);
    const p = this.plugin;
    const totals = p.stats();
    const summary = this.el('div', 'rv-overview', null, wrap);
    const meter = this.el('div', 'rv-ring', totals.mastered + '/' + totals.total, summary);
    meter.style.setProperty('--rv-progress', (totals.total ? 100 * totals.mastered / totals.total : 0) + '%');
    meter.setAttribute('aria-label', '已掌握 ' + totals.mastered + ' 个，共 ' + totals.total + ' 个');
    const count = this.el('div', null, null, summary);
    this.el('h4', null, '俄语单词', count);
    this.el('div', 'rv-meta', '掌握 ' + totals.mastered + ' · 学习中 ' + totals.learning, count);
    this.el('div', 'rv-meta', '到期 ' + totals.due + ' · 未过关 ' + totals.failed, count);

    const modes = this.el('div', 'rv-modes', null, wrap);
    const stats = p.modeStats();
    for (const [index, [key, label]] of Object.entries(MODES).entries()) {
      const button = this.button(modes, label, () => this.startMode(key));
      button.setAttribute('aria-pressed', String(this.mode === key));
      const result = stats[key];
      const accuracy = result.total ? Math.round(result.correct / result.total * 100) + '% · ' + result.total + ' 次' : '未开始';
      this.el('small', null, 'Alt+' + (index + 1) + ' · ' + accuracy, button);
    }
    const actions = this.el('div', 'rv-btns rv-tools', null, wrap);
    this.button(actions, '随便背一组', () => this.startMode('flashcard'));
    this.button(actions, '词条与历史', () => p.searchProgress());
    this.button(actions, '打印未过关词', () => p.printFailed());
    if (p.lastBackup) this.el('div', 'rv-hint', '最近自动备份 ' + p.lastBackup, wrap);

    const word = this.currentWord();
    if (!word) {
      const empty = this.el('div', 'rv-empty', null, wrap);
      this.el('p', null, p.words.length ? '这组词练完了。' : '词表还没加载出来。', empty);
      this.button(empty, p.words.length ? '再练一组' : '重新读取词表', async () => {
        if (!p.words.length) await p.loadWords();
        this.startMode(this.mode);
      });
      return;
    }
    const exercise = this.el('div', 'rv-exercise', null, wrap);
    if (this.mode === 'review' || this.mode === 'flashcard') this.renderFlashcard(exercise, word);
    else if (this.mode === 'cloze') this.renderCloze(exercise, word);
    else if (this.mode === 'choice') this.renderMeaningChoice(exercise, word);
    else this.renderTyping(exercise, word);
    const footer = this.el('div', 'rv-card-footer', null, wrap);
    const state = p.getState(this.currentIndex());
    this.el('span', 'rv-progress', (this.pos + 1) + '/' + this.queue.length + ' · 下次复习 '
      + (p.nextDate(state) || '待开始'), footer);
    if (this.mode === 'flashcard' || this.revealed || this.answered) {
      this.button(footer, '此词历史', () => p.showHistory(this.currentIndex(), () => this.render()));
    }
    const keyTargets = { ' ': wrap.querySelector('[data-rv-key="space"]'), Enter: wrap.querySelector('[data-rv-key="enter"]') };
    for (const key of ['1','2','3','4']) keyTargets[key] = wrap.querySelector('[data-rv-key="' + key + '"]');
    wrap.onkeydown = (event) => {
      if (event.isComposing || event.keyCode === 229) return;
      const key = event.altKey && /^Digit[1-4]$/.test(event.code) ? event.code.slice(-1) : event.key;
      const mode = Object.keys(MODES)[Number(key) - 1];
      if (event.altKey && mode) { event.preventDefault(); this.startMode(mode); return; }
      if (event.target.matches('input,textarea,select') || event.metaKey || event.ctrlKey) return;
      if (event.target.matches('button') && (key === ' ' || key === 'Enter')) return;
      const target = keyTargets[key];
      if (target && !target.disabled) { event.preventDefault(); target.click(); }
    };
    wrap.tabIndex = -1;
    if (hadFocus || document.activeElement === document.body) {
      (wrap.querySelector('input:not(:disabled)') || keyTargets.Enter || keyTargets[' '] || wrap).focus({ preventScroll: true });
    }
  }

  button(parent, label, callback, key) {
    const button = this.el('button', null, label, parent);
    button.type = 'button';
    if (key) button.dataset.rvKey = key;
    button.onclick = callback;
    return button;
  }

  async answer(level, response, expected) {
    if (this._saving || this.answered) return;
    this._saving = true;
    const pos = this.pos;
    const mode = this.mode;
    const idx = this.currentIndex();
    try {
      const saved = await this.plugin.grade(idx, level, mode, response, expected);
      if (!saved || this.pos !== pos || this.mode !== mode || this.currentIndex() !== idx) return;
      this.answered = true;
      this.feedback = { ok: level === 'good', partial: level === 'hard', picked: response, expected };
      const state = this.plugin.getState(idx);
      this.feedback.date = state.next;
      this.render();
      new Notice('已记录 · 下次复习 ' + state.next);
    } finally { this._saving = false; }
  }

  feedbackRow(wrap) {
    if (!this.feedback) return;
    const { ok, partial, expected, date } = this.feedback;
    const message = (ok ? '答对了。' : partial ? '已记录部分回忆。' : '再看一遍。') + ' 参考答案 ' + expected;
    this.el('div', 'rv-feedback ' + (ok ? 'ok' : 'bad'), message, wrap);
    this.el('div', 'rv-hint', '下次复习 ' + date, wrap);
    this.button(wrap, '下一个 · Enter', () => this.nextCard(), 'enter');
  }

  pronunciation(card, word) {
    const speech = card.ownerDocument.defaultView.speechSynthesis;
    this._speech = speech;
    const button = this.button(card, '发音不可用', () => {});
    const audio = typeof word.audio === 'string' && word.audio.startsWith(this.plugin.manifest.dir + '/')
      ? this.plugin.app.vault.adapter.getResourcePath(word.audio) : '';
    if (audio) {
      button.textContent = '教材音频';
      button.onclick = () => new Audio(audio).play().catch(() => new Notice('这个词的音频不可用'));
      return;
    }
    const ready = () => {
      if (!button.isConnected) return;
      const voice = speech?.getVoices().find((candidate) => candidate.lang.startsWith('ru') && candidate.localService);
      button.disabled = !voice;
      button.textContent = voice ? '系统俄语发音' : '发音不可用';
      button.onclick = () => {
        if (!voice) return;
        const utterance = new SpeechSynthesisUtterance(baseForm(word.russian));
        utterance.lang = voice.lang;
        utterance.voice = voice;
        utterance.onerror = () => new Notice('系统俄语发音暂不可用');
        speech.cancel();
        speech.speak(utterance);
      };
    };
    ready();
    if (speech && button.disabled) speech.addEventListener('voiceschanged', ready, { once: true });
  }

  renderFlashcard(wrap, word) {
    const p = this.plugin;
    const idx = this.currentIndex();
    const state = p.getState(idx);
    const card = this.el('div', 'rv-card' + (this.revealed ? ' is-flipped' : ''), null, wrap);
    this.el('div', 'rv-ru', word.russian, card);
    this.el('div', 'rv-meta', [word.pos, word.gender, word.book && word.book + ' · 第' + word.lesson + '课'].filter(Boolean).join(' · '), card);
    this.pronunciation(card, word);
    if (this.revealed) {
      this.el('div', 'rv-zh', word.chinese, card);
      if (word.definitionRu) this.el('div', 'rv-usage', '词表释义 · ' + word.definitionRu, card);
      const examples = [word.exampleRu, word.example2Ru, word.example3Ru].map((ru, index) => ({
        ru, zh: index ? word['example' + (index + 1) + 'Zh'] : word.exampleZh,
      })).filter((example) => example.ru);
      const example = examples[this.exampleIdx % examples.length];
      this.el('div', 'rv-usage', example
        ? '词表例句 · ' + example.ru + (example.zh ? '（' + example.zh + '）' : '')
        : '词表暂无例句。', card);
      if (examples.length > 1) this.button(card, '换一句', () => { this.exampleIdx++; this.render(); });
      for (const [title, value] of [['词表用法', word.usageNotes], ['词表重音与词形', word.formsNote], ['词表体对偶', word.aspectPair]]) {
        if (value) this.el('div', 'rv-usage', title + ' · ' + value, card);
      }
    }
    const actions = this.el('div', 'rv-btns', null, wrap);
    if (!this.revealed) {
      this.button(actions, '翻卡 · 空格', () => { this.revealed = true; this.render(); }, 'space');
    } else if (this.mode === 'flashcard') {
      this.button(actions, '下一个 · Enter', () => this.nextCard(), 'enter');
    } else if (!this.answered) {
      for (const [position, [title, score]] of [['忘了', 'again'], ['部分想起', 'hard'], ['认识', 'good']].entries()) {
        this.button(actions, (position + 1) + ' · ' + title, () => this.answer(score, '自评：' + title, word.chinese), String(position + 1));
      }
    }
    if (this.revealed || state.status === 'mastered') {
      this.button(actions, state.status === 'mastered' ? '撤销掌握' : '标为已掌握', async () => {
        if (await p.setMastery(idx, state.status !== 'mastered')) {
          new Notice(state.status === 'mastered' ? '已加入今日队列' : '已设置维护复习');
          this.render();
        }
      });
    }
    this.feedbackRow(wrap);
  }

  renderChoice(wrap, options, correct, expected = correct) {
    const opts = this.el('div', 'rv-opts', null, wrap);
    for (const [position, option] of options.entries()) {
      const button = this.button(opts, (position + 1) + ' · ' + option, () => {
        this.answer(option === correct ? 'good' : 'again', option, expected);
      }, String(position + 1));
      button.disabled = this.answered;
      if (this.answered && option === correct) button.classList.add('is-correct');
      if (this.feedback?.picked === option && !this.feedback.ok) button.classList.add('is-wrong');
    }
    this.feedbackRow(wrap);
  }

  renderCloze(wrap, word) {
    this.cloze ||= this.clozeCache?.[this.currentIndex()] || makeCloze(word, this.plugin.words);
    const card = this.el('div', 'rv-card', null, wrap);
    if (!this.cloze) {
      this.el('p', 'rv-empty', '这一词条没有可用句子。', card);
      this.button(wrap, '下一个 · Enter', () => this.nextCard(), 'enter');
      return;
    }
    const { sentence, answer, options, observed, source } = this.cloze;
    this.el('div', 'rv-meta', source + ' · 选择所缺词的原形', card);
    this.el('div', 'rv-ru', sentence, card);
    const expected = answer + (answersEqual(observed, answer) ? '' : '（原文词形 ' + observed + '）');
    this.renderChoice(wrap, options, answer, expected);
  }

  renderMeaningChoice(wrap, word) {
    const card = this.el('div', 'rv-card', null, wrap);
    this.el('div', 'rv-zh', word.chinese, card);
    this.el('div', 'rv-meta', [word.pos, word.book + ' · 第' + word.lesson + '课'].filter(Boolean).join(' · '), card);
    if (!this.cloze) {
      const candidates = shuffle(this.plugin.words.filter((row) => row !== word && row.chinese !== word.chinese));
      const options = new Set([word.russian]);
      for (const candidate of candidates) {
        if (options.size >= 4) break;
        options.add(candidate.russian);
      }
      this.cloze = { options: shuffle([...options]) };
    }
    this.renderChoice(wrap, this.cloze.options, word.russian);
  }

  renderTyping(wrap, word) {
    const card = this.el('div', 'rv-card', null, wrap);
    this.el('div', 'rv-zh', word.chinese, card);
    this.el('div', 'rv-meta', [word.pos, word.gender].filter(Boolean).join(' · '), card);
    const input = this.el('input', 'rv-input', null, card);
    input.type = 'text';
    input.placeholder = '输入俄语，可省略重音符号';
    input.setAttribute('aria-label', '输入俄语拼写');
    input.autocomplete = 'off';
    if (this.answered) { input.value = this.feedback.picked; input.disabled = true; }
    const submit = () => {
      const value = input.value.trim();
      if (!value) { new Notice('输入俄语，或选「不会拼」'); return; }
      const correct = answersEqual(value, baseForm(word.russian)) || answersEqual(value, word.russian);
      this.answer(correct ? 'good' : 'again', value, word.russian);
    };
    input.onkeydown = (event) => {
      if (event.key === 'Enter' && !event.isComposing && event.keyCode !== 229) { event.preventDefault(); submit(); }
    };
    if (!this.answered) {
      const buttons = this.el('div', 'rv-btns', null, wrap);
      this.button(buttons, '检查 · Enter', submit);
      this.button(buttons, '不会拼', () => this.answer('again', '不会拼', word.russian));
    }
    this.feedbackRow(wrap);
  }

}

/* ---------------- 设置页 ---------------- */

class VocabSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.addClass('sl-settings-russian-vocab');
    const p = this.plugin;
    containerEl.createEl('p', { text: '桌面专用 · 当前词表 ' + p.words.length + ' 词' });
    new Setting(containerEl).setName('进度备份').setDesc('每日自动备份。最近一次：' + (p.lastBackup || '尚未备份'))
      .addButton((b) => b.setButtonText('导出 JSON').onClick(() => p.downloadProgress()))
      .addButton((b) => b.setButtonText('导入 JSON').onClick(() => p.pickProgress()))
      .addButton((b) => b.setButtonText('恢复导入前快照').onClick(() => p.rollbackImport()));
    new Setting(containerEl)
      .setName('未过关单词文件')
      .setDesc('没过关的单词自动写入这个仓库文件，dsh 直接读它。改路径后点「导出未过关单词」立即重写。')
      .addText((text) => text
        .setPlaceholder('俄语-未过关单词.md')
        .setValue(p.settings.failedFilePath)
        .onChange(async (value) => {
          p.settings.failedFilePath = value;
          await p.saveSettings();
        }));
    new Setting(containerEl)
      .setName('每天新词')
      .setDesc('「今日复习」里每天最多补几个没学过的新词。')
      .addText((text) => text
        .setPlaceholder('10')
        .setValue(String(p.settings.dailyNew))
        .onChange(async (value) => {
          const n = parseInt(value, 10);
          if (!isNaN(n) && n > 0) {
            p.settings.dailyNew = n;
            await p.saveSettings();
          }
        }));
    new Setting(containerEl)
      .setName('导出未过关单词')
      .setDesc('立即把当前的未过关单词重写到上面的文件里。')
      .addButton((btn) => btn
        .setButtonText('立即导出')
        .onClick(async () => {
          if (await p.writeFailedFile()) new Notice('未过关单词已写入 ' + p.settings.failedFilePath);
        }));
  }
}

module.exports = RussianVocabPlugin;

// 供单测的纯函数导出（Obsidian 加载时忽略）
module.exports._test = {
  View: VocabView,
  stemOf: stemOf,
  baseForm: baseForm,
  pairForm: pairForm,
  tokMatches: tokMatches,
  normalizeAnswer: normalizeAnswer,
  answersEqual: answersEqual,
  todayStr: todayStr,
  addDays: addDays,
  makeCloze: makeCloze,
  buildFailedMarkdown: buildFailedMarkdown,
  isFailed: isFailed,
  SRS_INTERVALS: SRS_INTERVALS,
};
