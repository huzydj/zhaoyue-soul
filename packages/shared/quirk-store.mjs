// Single source of truth for the plugin, the editor and save_quirk.
// No plugin imports here. The editor also works without an active DSH agent.
import { randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, lstatSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { dshHome } from './instance.mjs';

export const quirkDir = () => join(dshHome(), 'quirks');
export const LEARNED = 'learned-memes.json';
export const targets = {
  meme: ['memes.json', '常用梗', 'items'],
  taboo: ['taboos.json', '全局禁词', 'taboos'],
  tic: ['tics.json', '口癖与场景反应', 'tics'],
  reaction: ['tics.json', '口癖与场景反应', 'reactions'],
  preference: ['memes.json', '常用梗', 'preferences'],
};
const fields = Object.entries(targets).map(([kind, [, , field]]) => [field, kind]);
const filenames = new Map([...Object.values(targets).map(([filename, title]) => [filename, title]), [LEARNED, '自学词包']]);
const cache = new Map();
const unreadableFile = Object.freeze({});
const list = value => Array.isArray(value) ? value : [];
const clean = value => typeof value === 'string' ? value.replace(/\s+/gu, ' ').trim() : '';
const normalize = value => clean(value).normalize('NFKC').toLowerCase();
const keyOf = (kind, name) => kind + ':' + normalize(name);
const validFile = name => typeof name === 'string' && /^[^/\\\0\r\n]+\.json$/u.test(name);
const unique = values => [...new Map(values.filter(Boolean).map(v => [normalize(v), v])).values()];

export class QuirkError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

function text(value, limit, label) {
  if (value != null && typeof value !== 'string') throw new QuirkError(label + '需要填写文字');
  const s = clean(value);
  if (Array.from(s).length > limit) throw new QuirkError(`${label}不能超过 ${limit} 字`);
  return s;
}

function terms(input, label, limit = 120) {
  if (input == null) return [];
  if (!Array.isArray(input)) throw new QuirkError(label + '格式不正确');
  const items = unique(input.map(v => text(v, limit, label)));
  if (items.length > 12) throw new QuirkError(label + '不能多于 12 项');
  return items;
}

// Preserve the legacy reader's length and cooldown handling for imported
// data. Explicit writes report errors instead of silently truncating edits.
function legacyItem(raw) {
  const clipped = (v, n) => Array.from(clean(v)).slice(0, n).join('');
  return { ...raw, name: clipped(raw?.name, raw?.pattern ? 400 : 80), pattern: clipped(raw?.pattern, 400),
    meaning: clipped(raw?.meaning, 400), reason: clipped(raw?.reason ?? raw?.meaning, 400),
    howToPlay: clipped(raw?.howToPlay, 400), avoid: clipped(raw?.avoid, 240),
    triggers: list(raw?.triggers).map(value => clipped(value, 120)) };
}

const patternEnd = value => value.startsWith('/') ? value.lastIndexOf('/') : -1;
function triggerPattern(value) {
  const end = patternEnd(value);
  if (end > 0) return new RegExp(value.slice(1, end), value.slice(end + 1));
}

function validate(kind, input, existing = false) {
  const pattern = kind === 'taboo' && text(input.pattern, 400, '禁用内容');
  const name = text(input.name, kind === 'taboo' ? 400 : 80, '名称') || pattern;
  const meaning = text(kind === 'taboo' ? input.reason ?? input.meaning : input.meaning, 400, '含义');
  if (!name || (!meaning && !(existing && kind === 'taboo'))) throw new QuirkError('请填写词条名称和含义');
  if (!existing && input.enabled !== undefined && typeof input.enabled !== 'boolean') throw new QuirkError('开关值无效');
  if (kind === 'preference' && input.suppressMemes !== undefined && typeof input.suppressMemes !== 'boolean')
    throw new QuirkError('请确认场景内是否跳过玩梗');
  const enabled = input.enabled !== false;
  if (kind === 'taboo') return { name, enabled, pattern: pattern || name, reason: meaning };
  const triggers = (existing ? unique(list(input.triggers).map(clean)) : terms(input.triggers, '触发词')).filter(v => {
    try { triggerPattern(v); return true; }
    catch {
      if (existing) return false;
      throw new QuirkError('触发词中的正则表达式无效');
    }
  });
  const aliases = terms(input.aliases, '别名', 80).filter(v => normalize(v) !== normalize(name));
  const scenes = terms(typeof input.scenes === 'string' ? [input.scenes] : input.scenes, '适用场景', 160);
  let cooldownTurns = kind === 'preference' ? 0 : input.cooldownTurns ?? 2;
  if (existing) cooldownTurns = Number.isInteger(cooldownTurns) ? Math.min(100, Math.max(0, cooldownTurns)) : 2;
  if (!Number.isInteger(cooldownTurns) || cooldownTurns < 0 || cooldownTurns > 100) throw new QuirkError('冷却轮数须为 0 到 100 之间的整数');
  return { kind, name, meaning, enabled, triggers, aliases, scenes,
    howToPlay: text(input.howToPlay, 400, '用法'), avoid: text(input.avoid, 240, '使用限制'), cooldownTurns,
    ...(kind === 'preference' && { suppressMemes: input.suppressMemes === true }) };
}

function literal(value) {
  const keyword = value.toLowerCase();
  return (_, lower) => lower.includes(keyword);
}

function compileTrigger(value) {
  const re = triggerPattern(value);
  if (!re) return literal(value);
  return text => { re.lastIndex = 0; return re.test(text); };
}

function compile(row) {
  const { item, kind, key } = row;
  const { name, aliases, triggers, meaning, howToPlay } = item;
  const names = [...(name.startsWith('/') ? [name] : name.split('/')), ...aliases].map(clean).filter(Boolean);
  const matches = triggers.length ? triggers.map(compileTrigger) : [literal(name)];
  matches.push(...aliases.map(literal));
  // A scene trigger such as "困了" is not evidence that the reply used "续命咖啡".
  const usage = names.map(literal);
  const quotes = [...`${meaning} ${howToPlay}`.matchAll(/「([^」]+)」|“([^”]+)”/gu)];
  const promptedUsage = unique(quotes.flatMap(m => (m[1] ?? m[2]).split('/')).map(clean))
    .map(literal);
  return { ...item, kind, key, matches, usage, promptedUsage };
}

function read(file) {
  const data = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new QuirkError('词包格式无效');
  return data;
}

function identities(kind, item) {
  return unique([item.name, item.pattern, ...list(item.aliases)]).map(n => keyOf(kind, n));
}

// Split only taboo patterns. An overlap with a manual rule blocks a learned
// suggestion but does not make the two entries interchangeable during edits.
function tabooWords({ name, pattern }) {
  return unique([normalize(name), normalize(pattern), ...normalize(pattern || name).split('/').map(clean)]);
}

function collect(files, warn) {
  const rows = [];
  const issues = [];
  const identitiesByKey = new Map();
  const manualWords = new Map();
  // A disabled manual rule still owns its name, preventing silent reactivation
  // of a previously shadowed learned variant. Within a file keep the last edit.
  for (const [file, { pack }] of files) {
    if (!pack) continue;
    for (const [field, fallback] of fields) {
      if (pack[field] !== undefined && !Array.isArray(pack[field])) issues.push(file + ' ' + field);
      for (const [index, raw] of list(pack[field]).entries()) {
        const kind = field === 'items' ? raw?.kind ?? pack.kind ?? fallback : fallback;
        if (typeof kind !== 'string' || !Object.hasOwn(targets, kind)) continue;
        try {
          const item = validate(kind, legacyItem(raw), true);
          const row = { file, field, index, kind, item, id: `${file}:${field}:${index}`,
            key: keyOf(kind, item.name), source: file === LEARNED ? 'learned' : 'manual',
            active: pack.enabled !== false && item.enabled, identities: identities(kind, item) };
          rows.push(row);
        } catch {
          issues.push(`${file} ${field}[${index}]`);
          warn(`[quirk-pack] Invalid entry ${file} ${field}[${index}]`);
        }
      }
    }
  }
  for (const row of [...rows].reverse().sort((a, b) => (a.source === 'learned') - (b.source === 'learned'))) {
    const words = row.kind === 'taboo' ? tabooWords(row.item) : [row.item.name, ...row.item.aliases].map(normalize);
    const sameEntry = row.identities.map(id => identitiesByKey.get(id)).find(Boolean);
    const winner = sameEntry ||
      (row.source === 'learned' && row.kind === 'taboo' && words.map(word => manualWords.get(word)).find(Boolean));
    if (winner) {
      if (!sameEntry) row.manualWordConflict = true;
      row.shadowedBy = winner.id;
      (winner.shadows ??= []).push(row.id);
    } else {
      for (const id of row.identities) identitiesByKey.set(id, row);
      if (row.source === 'manual') for (const word of words) manualWords.set(word, row);
    }
    row.effective = row.active && !winner;
  }
  const taboos = rows.filter(r => r.effective && r.kind === 'taboo').map(r => r.item);
  const banned = new Set(taboos.flatMap(tabooWords));
  const entries = [];
  for (const row of rows) if (row.effective && row.kind !== 'taboo') {
    if ([row.item.name, ...row.item.aliases].some(n => banned.has(normalize(n)))) {
      row.effective = false;
      row.banned = true;
    } else entries.push(compile(row));
  }
  return { revision: randomUUID(), files, rows, entries, taboos, issues, manualWords };
}

export function loadPacks(dir = quirkDir(), warn = console.warn) {
  dir = resolve(dir);
  const previous = cache.get(dir);
  const files = new Map();
  let names = [];
  try { names = readdirSync(dir).filter(validFile).sort(); }
  catch (error) {
    if (error.code !== 'ENOENT') warn('[quirk-pack] Could not read pack directory');
  }
  for (const name of names) {
    const file = join(dir, name);
    try {
      const stat = lstatSync(file, { bigint: true });
      if (!stat.isFile()) { files.set(name, unreadableFile); continue; }
      const signature = [stat.mtimeNs, stat.ctimeNs, stat.size, stat.ino].join(':');
      const prior = previous?.files.get(name);
      if (signature === prior?.signature) { files.set(name, prior); continue; }
      files.set(name, { signature });
      files.get(name).pack = read(file);
    } catch {
      if (!files.has(name)) {
        files.set(name, unreadableFile);
        if (previous?.files.get(name) === unreadableFile) continue;
      }
      warn(`[quirk-pack] Skipping unreadable or invalid JSON pack: ${name}`);
    }
  }
  if (previous?.files.size === files.size && [...files].every(([file, data]) => previous.files.get(file) === data))
    return previous;
  const snapshot = collect(files, warn);
  cache.set(dir, snapshot);
  return snapshot;
}

export function listQuirks(state = loadPacks()) {
  const packs = [];
  const unreadable = [];
  for (const [file, { pack }] of state.files) {
    if (!pack) { unreadable.push(file); continue; }
    packs.push({ file, pack: clean(pack.pack) || filenames.get(file) || file, enabled: pack.enabled !== false,
      kind: pack.kind, ...Object.fromEntries(fields.map(([field]) => [field, list(pack[field])])) });
  }
  return { packs, rows: state.rows, revision: state.revision, unreadable, issues: state.issues };
}

function write(dir, file, data) {
  const temp = join(dir, `.${file}.${randomUUID()}.tmp`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    writeFileSync(temp, JSON.stringify(data, null, 2) + '\n', { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    renameSync(temp, join(dir, file));
  } finally { rmSync(temp, { force: true }); }
}

function writable(state, file, kind) {
  if (!validFile(file)) throw new QuirkError('词包文件名无效');
  const source = state.files.get(file);
  if (!source && (!kind || (file !== LEARNED && file !== targets[kind][0]))) throw new QuirkError('词包不存在', 404);
  if (source && !source.pack) throw new QuirkError('词包无法读取，请修复后再保存', 409);
  const data = source ? structuredClone(source.pack) : {
    enabled: true, pack: filenames.get(file),
  };
  return data;
}

function matches(row, wanted) { return row.identities.some(id => wanted.includes(id)); }

function put(state, dir, file, kind, item, before) {
  const data = writable(state, file, kind);
  const field = before?.field ?? targets[kind][2];
  const items = data[field] ??= [];
  if (!Array.isArray(items)) throw new QuirkError('词包条目格式无效');
  if (before) {
    items[before.index] = { ...items[before.index], ...item };
    // Consolidate duplicate rows in this file only, never across sources.
    const duplicates = state.rows.filter(r => r.file === file && r.id !== before.id && r.kind === kind &&
      (r.key === before.key || r.key === keyOf(kind, item.name)));
    removeFrom(data, duplicates);
  } else items.push(item);
  write(dir, file, data);
}

function removeFrom(data, rows) {
  for (const row of [...rows].sort((a, b) => b.index - a.index)) data[row.field].splice(row.index, 1);
}

// The first extra keyword supplements the old literal default. Materialize
// it in the existing trigger syntax so later panel renames cannot turn a
// name such as "/ha/i" into a pattern. Panel edits still replace the list.
function addTriggers({ name, triggers }, additions) {
  const keyword = patternEnd(name) > 0 ? `/${RegExp.escape(name)}/i` : name;
  if (!triggers.length || triggers.includes(keyword))
    additions = additions.filter(value => normalize(value) !== normalize(name));
  if (!additions.length) return triggers;
  return unique([...(triggers.length ? triggers : [keyword]), ...additions]);
}

function learnedFields(prior, input, kind) {
  const next = { ...prior };
  for (const field of ['name', 'meaning', 'howToPlay', 'avoid', 'suppressMemes', 'cooldownTurns']) {
    if (input[field] !== undefined && input[field] !== '') next[field] = input[field];
  }
  for (const field of ['triggers', 'aliases', 'scenes']) {
    if (input[field] === undefined) continue;
    const extra = field === 'scenes' && typeof input[field] === 'string' ? [input[field]] : input[field];
    const additions = terms(extra, field, field === 'scenes' ? 160 : 120);
    next[field] = field === 'triggers' && prior?.triggers ? addTriggers(prior, additions)
      : unique([...(prior?.[field] ?? []), ...additions]);
  }
  if (prior) {
    next.name = prior.name;
    if (kind !== 'taboo' && normalize(input.name) !== normalize(prior.name))
      next.aliases = unique([...(next.aliases ?? []), input.name]);
  }
  if (kind === 'taboo' && input.meaning) next.reason = input.meaning;
  return next;
}

function targetOf(state, file, kind, input) {
  if (input.id) {
    const found = state.rows.find(row => row.file === file && row.kind === kind && row.id === input.id);
    if (!found || input.revision !== state.revision) throw new QuirkError('词包已更新，请刷新并核对差异', 409);
    return found;
  }
  const id = keyOf(kind, input.name || input.pattern);
  return state.rows.findLast(r => r.file === file && r.kind === kind && r.identities.includes(id));
}

// The entire read-modify-replace sequence is synchronous. Panel requests and
// model calls share one process and cannot interleave these operations.
export function changeQuirkPack(dir = quirkDir(), action, input, learned = false) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new QuirkError('请求格式无效');
  const kind = input.kind ?? 'meme';
  if (typeof kind !== 'string' || !Object.hasOwn(targets, kind)) throw new QuirkError('词条类型无效');
  const file = learned ? LEARNED : input.file ?? targets[kind][0];
  const state = loadPacks(dir);
  if (input.revision !== undefined && input.revision !== state.revision)
    throw new QuirkError('词包已变化，请刷新后核对差异', 409);
  if (action === 'toggle') {
    const data = writable(state, file);
    if (typeof input.enabled !== 'boolean') throw new QuirkError('开关值无效');
    data.enabled = input.enabled;
    write(dir, file, data);
    return { file, enabled: data.enabled };
  }

  let row = targetOf(state, file, kind, input);
  const counterparts = (otherFile, value) => state.rows.filter(r => otherFile(r.file) &&
    matches(r, identities(kind, value)));
  if (action === 'save') {
    let prior = row?.item;
    if (learned && kind !== 'taboo') {
      // Exact normalized identities or an explicit alias only. Never guess that
      // two related expressions with different spellings are interchangeable.
      const wanted = identities(kind, { name: input.name, aliases: terms(input.aliases, '别名', 80) });
      row ??= state.rows.findLast(r => r.file === file && matches(r, wanted));
      prior = row?.item ?? state.rows.findLast(r => r.source === 'manual' && matches(r, wanted))?.item;
    }
    const changed = learned ? learnedFields(prior, input, kind) : { ...prior, ...input };
    if (kind === 'taboo' && learned) {
      // Only the expression from the verified sentence, never a matching
      // label or a longer list copied from a different rule.
      changed.name = input.name;
      changed.pattern = input.name;
    }
    if (kind === 'taboo' && !learned && input.meaning && input.reason === undefined) changed.reason = input.meaning;
    const item = validate(kind, changed);
    const same = counterparts(f => f === file, item);
    if (row && input.createOnly) throw new QuirkError('已存在同名词条，请直接编辑', 409);
    if (same.some(r => r.id !== row?.id && row?.key !== r.key))
      throw new QuirkError('名称或别名与已有词条冲突，请核对', 409);
    const others = counterparts(f => f !== file, item);
    if (file !== LEARNED && others.some(r => r.source === 'manual'))
      throw new QuirkError('另一个手动词包含有同名词条，请在原条目中编辑', 409);
    if (learned && kind === 'meme' && !item.scenes.length && !prior)
      throw new QuirkError('请根据词义补充适用场景，不确定时先不要保存');
    if (learned && kind === 'preference' && !item.triggers.length && !row)
      throw new QuirkError('场景偏好需要触发词，请写明具体适用情境');
    const manualWord = learned && kind === 'taboo' && tabooWords(item).some(word => state.manualWords.has(word));
    // The model may suggest a ban but cannot silently disable a manual expression.
    if (manualWord) item.enabled = false;
    const result = { file, kind, name: item.name, conflict: !!(others.length || manualWord) };
    if (learned && prior && JSON.stringify(prior) === JSON.stringify(item))
      return { ...result, unchanged: true };
    put(state, dir, file, kind, item, row);
    return result;
  }

  if (!row) throw new QuirkError('词条不存在，请刷新后重试', 404);
  const data = writable(state, file);
  const duplicates = state.rows.filter(r => r.file === file && row.key === r.key);
  if (action === 'enable') {
    if (typeof input.enabled !== 'boolean') throw new QuirkError('开关值无效');
    for (const r of duplicates) data[r.field][r.index].enabled = input.enabled;
    write(dir, file, data);
    return { file, enabled: input.enabled };
  }
  if (action === 'promote') {
    if (file !== LEARNED) throw new QuirkError('仅自学词条可以转为手动维护');
    const existing = counterparts(f => f !== file, row.item);
    if (existing.length > 1) throw new QuirkError('有多个手动词条冲突，请先处理重复条目', 409);
    const before = existing[0];
    if (row.manualWordConflict && input.confirmTaboo !== true)
      throw new QuirkError('此禁词涉及手动维护的词条，请先确认影响', 409);
    if (before && input.replace !== true) throw new QuirkError('同名手动词条已存在，请先确认差异', 409);
    put(state, dir, before?.file ?? targets[kind][0], kind, row.item, before);
    // A failure removing the old copy only leaves a shadowed learned entry.
  } else if (action === 'delete') {
    const shadows = state.rows.filter(r => r.file === LEARNED && duplicates.some(d => d.id === r.shadowedBy));
    if (file !== LEARNED && shadows.some(r => r.item.enabled)) {
      if (typeof input.disableLearned !== 'boolean') throw new QuirkError('删除将恢复同名自学词条，请选择是否同时停用', 409);
      if (input.disableLearned) {
        const other = writable(state, LEARNED);
        for (const r of shadows) other[r.field][r.index].enabled = false;
        write(dir, LEARNED, other);
      }
    }
  } else throw new QuirkError('操作类型无效');

  removeFrom(data, duplicates);
  write(dir, file, data);
  return { file, removed: duplicates.length };
}

const intents = ['definition', 'correction', 'preference', 'ban'];

function explicitBan(name, evidence, directText) {
  if (!name || !evidence || !evidence.includes(name) || /^(?:这|那|该)(?:个|句|种)?(?:话|词|梗|表达|说法)$/u.test(name))
    return false;
  // Match a whole sentence, not an instruction quoted inside a counterexample.
  const sentence = evidence.replace(/[。!！.]+$/u, '').trim();
  if (!String(directText).split(/[。!\n！]/u).some(s => normalize(s).replace(/\.+$/u, '').trim() === sentence)) return false;
  const command = sentence.replace(name, '◆').replace(/[\s,，:：、。“”「」"'‘’《》]/gu, '');
  if (/^(?:以后|今后|永久|全局|请|把|将)+◆(?:列为|设为|加入)(?:全局|永久)?禁词(?:列表)?$/u.test(command)) return true;
  const scope = /(?:以后|今后|永远|从现在起|再也|任何时候|任何场合|任何场景|任何情况|一律|全局|永久)/gu;
  if (!command.match(scope)) return false;
  return /^(?:请|我希望你|我要求你|我想让你|你|记住|在|都|也)*(?:不要|别|禁止|不准|不许|禁用|不能)(?:再|使用|用|说|讲|提到|提|出现)*◆(?:这个词|这个梗|这种表达|这句话)?(?:了|哦|吧)?$/u.test(command.replace(scope, ''));
}

export function saveQuirkEntry(dir, args, directText = '') {
  const intent = args.intent ?? 'definition';
  if (!clean(args.name)) throw new QuirkError('请明确要学习的词条名称');
  if (!intents.includes(intent)) throw new QuirkError('请先区分词义、用法纠正、场景偏好和明确禁令');
  const kind = intent === 'preference' ? 'preference' : args.kind ?? (intent === 'ban' ? 'taboo' : 'meme');
  if (kind === 'taboo' || intent === 'ban') {
    // Taboo proposals require direct, unambiguous owner words from THIS turn.
    // Correcting one utterance must never silently ban an unrelated phrase.
    const name = normalize(args.name);
    const evidence = normalize(args.evidence);
    if (kind !== 'taboo' || intent !== 'ban' || !explicitBan(name, evidence, directText))
      throw new QuirkError('只有主人明确要求全局禁用某个词时才保存禁令。局部纠正请改用 correction');
  }
  const result = changeQuirkPack(dir, 'save', { ...args, kind }, true);
  if (result.unchanged) return '词条已经记录，无需重复学习。';
  if (result.conflict) return `「${result.name}」由主人手动维护，仅保留自学建议。`;
  return `已记下「${result.name}」。`;
}
