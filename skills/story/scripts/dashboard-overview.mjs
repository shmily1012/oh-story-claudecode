// 故事总览：从长篇项目的人物卡、关系表、大纲、卷纲和写作记录里整理出「人物 / 进程 / 坑」三块只读视图。
// 这里只做解析，不碰文件系统：读文件和列目录由 dashboard-server.mjs 按工作区的路径规则代办，
// 读不到的文件一律当作没有，解析不了的行跳过，最终给前端的永远是一份可以部分为空的结果。

const MAX_CARD_FILES = 200;
const MAX_VOLUME_FILES = 60;
const MAX_TABLE_ROWS = 400;
const MAX_FIELD_LENGTH = 400;
const MAX_FIELDS = 24;
// 整页上限：异常巨大的关系表或伏笔表只取前面一部分，并在结果里标出 truncated，避免一次请求卡住服务。
const MAX_RELATION_ROWS = 400;
const MAX_NODES = 300;
const MAX_CONFLICTS = 100;
const MAX_THREADS = 500;
const MAX_NAME_KEYS = 500;
const CN_DIGITS = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
const CN_UNITS = { 十: 10, 百: 100, 千: 1000 };
const NUMBER = "(\\d+|[零〇一二两三四五六七八九十百千]+)";
const RANGE_PATTERN = new RegExp(
  `第\\s*${NUMBER}\\s*(?:章)?\\s*[-–—~～至到]+\\s*(?:第\\s*)?(?:约\\s*)?${NUMBER}\\s*章`,
);
const CHAPTER_PATTERN = new RegExp(`第\\s*${NUMBER}\\s*章`, "g");
const RESOLVED_STATUS = /回收|已收|兑现|resolved/i;
const DROPPED_STATUS = /放弃|过期|弃用/;
const NOT_YET_STATUS = /[未没待]/;
const VOLUME_PREFIX = /第\s*(?:\d+|[零〇一二两三四五六七八九十百千]+)\s*卷\s*$/;
const CN_NUMBER = /^(?:([一二两三四五六七八九])千)?(?:零?([一二两三四五六七八九])百)?(?:零?([一二两三四五六七八九]?)十)?(?:零?([一二三四五六七八九]))?$/;
const CATEGORY_ORDER = ["overdue", "open", "unscheduled", "unplanted", "closed"];

export function parseNumber(value) {
  const text = String(value ?? "").trim();
  if (/^\d+$/.test(text)) return Number(text);
  if (text === "零" || text === "〇") return 0;
  // 只认规范写法（十二、二十、一百零五、两千）；「九九」「百百」这类不是数，返回 null。
  const match = CN_NUMBER.exec(text);
  if (!text || !match) return null;
  const digit = (value) => (value ? CN_DIGITS[value] : 0);
  const tens = match[3] === undefined ? 0 : (match[3] ? digit(match[3]) : 1) * CN_UNITS.十;
  return digit(match[1]) * CN_UNITS.千 + digit(match[2]) * CN_UNITS.百 + tens + digit(match[4]);
}

// 「第三卷第10章」里的章号是卷内编号，不是全书章号，不能拿来和当前章比较。
function volumeRelative(value, index) {
  return VOLUME_PREFIX.test(value.slice(Math.max(0, index - 12), index));
}

export function chapterRange(text) {
  const match = RANGE_PATTERN.exec(String(text ?? ""));
  if (!match) return null;
  const start = parseNumber(match[1]);
  const end = parseNumber(match[2]);
  return Number.isSafeInteger(start) && Number.isSafeInteger(end) && end >= start ? { start, end } : null;
}

export function firstChapter(text) {
  const value = String(text ?? "");
  for (const match of value.matchAll(CHAPTER_PATTERN)) {
    if (volumeRelative(value, match.index)) return null;
    const number = parseNumber(match[1]);
    if (Number.isSafeInteger(number)) return number;
  }
  return null;
}

// 预计回收写成「第23章埋，第26章收」时，第一个章号是埋的位置，跳过它。
export function resolutionChapter(text) {
  const value = String(text ?? "");
  for (const match of value.matchAll(CHAPTER_PATTERN)) {
    const after = value.slice(match.index + match[0].length, match.index + match[0].length + 2);
    if (/^\s*埋/.test(after)) continue;
    if (volumeRelative(value, match.index)) return null;
    const number = parseNumber(match[1]);
    if (Number.isSafeInteger(number)) return number;
  }
  return null;
}

function splitLines(text) {
  return String(text ?? "").replace(/^﻿/, "").replace(/\r\n?/g, "\n").split("\n");
}

function cleanInline(value) {
  return String(value ?? "")
    .replace(/<!--.*?-->/g, "")
    .replace(/\*\*|__|`/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function clip(value, limit = MAX_FIELD_LENGTH) {
  const characters = [...value];
  return characters.length > limit ? `${characters.slice(0, limit).join("")}…` : value;
}

function stripParentheticals(value) {
  return cleanInline(value).replace(/[（(][^）)]*[）)]/g, "").trim();
}

function isPlaceholder(value) {
  return !value || /[{}]/.test(value) || /^[-—–\s]+$/.test(value);
}

// 标题、表格和代码块之外的行才算正文；行号从 1 开始，和编辑器、预览一致。
function scanMarkdown(lines) {
  const headings = [];
  const tables = [];
  let inCode = false;
  let table = null;
  const flush = () => {
    if (table?.header) tables.push(table);
    table = null;
  };
  lines.forEach((line, index) => {
    if (line.trim().startsWith("```")) {
      flush();
      inCode = !inCode;
      return;
    }
    if (inCode) return;
    const heading = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (heading) {
      flush();
      headings.push({ level: heading[1].length, text: cleanInline(heading[2]), raw: heading[2], line: index + 1 });
      return;
    }
    if (/^\s*\|/.test(line)) {
      const cells = tableCells(line);
      if (!table) {
        table = { header: null, rows: [], line: index + 1, pending: cells };
        return;
      }
      if (!table.header) {
        if (cells.every((cell) => /^:?-{1,}:?$/.test(cell))) {
          table.header = table.pending;
          return;
        }
        table = { header: null, rows: [], line: index + 1, pending: cells };
        return;
      }
      if (table.rows.length < MAX_TABLE_ROWS) table.rows.push({ cells, line: index + 1 });
      return;
    }
    flush();
  });
  flush();
  return { headings, tables };
}

function tableCells(line) {
  const cells = [];
  let cell = "";
  const text = line.trim();
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === "\\" && text[index + 1] === "|") {
      cell += "|";
      index += 1;
    } else if (text[index] === "|") {
      cells.push(cell);
      cell = "";
    } else {
      cell += text[index];
    }
  }
  cells.push(cell);
  if (text.startsWith("|")) cells.shift();
  if (text.endsWith("|")) cells.pop();
  return cells.map(cleanInline);
}

// 标题所在小节：从标题下一行到下一个同级或更高级标题之前。
function sectionEnd(headings, heading, lineCount) {
  const next = headings.find((other) => other.line > heading.line && other.level <= heading.level);
  return next ? next.line - 1 : lineCount;
}

function headingAt(headings, line) {
  let current = null;
  for (const heading of headings) {
    if (heading.line > line) break;
    current = heading;
  }
  return current;
}

function columnIndex(header, patterns, fallback = -1) {
  for (const pattern of patterns) {
    const index = header.findIndex((cell) => pattern.test(cell));
    if (index >= 0) return index;
  }
  return fallback;
}

function joinPath(project, relativePath) {
  return project === "." || !project ? relativePath : `${project}/${relativePath}`;
}

/* ---------- 人物 ---------- */

const FIELD_LINE = /^([^\s：:|#>`[\]（(]{1,16}?)\s*(?:[（(]([^）)]{0,40})[）)])?\s*[：:]\s*(.*)$/;
const PROFILE_SECTION = /基本信息|基础信息|档案|身份|人物卡/;

export function parseCharacterCard(text, fileName) {
  const lines = splitLines(text);
  let start = 0;
  let frontName = "";
  if (lines[0]?.trim() === "---") {
    const end = lines.findIndex((line, index) => index > 0 && line.trim() === "---");
    if (end > 0) {
      for (const line of lines.slice(1, end)) {
        const match = /^name\s*:\s*["']?(.+?)["']?\s*$/.exec(line);
        if (match) frontName = match[1];
      }
      start = end + 1;
    }
  }
  const { headings } = scanMarkdown(lines);
  const fields = [];
  const values = new Map();
  let inCode = false;
  let titleName = "";
  let inProfile = true;
  for (let index = start; index < lines.length; index += 1) {
    const line = lines[index];
    if (line.trim().startsWith("```")) inCode = !inCode;
    if (inCode) continue;
    const heading = /^(#{1,6})\s+(.+)$/.exec(line);
    if (heading) {
      if (heading[1].length === 1 && !titleName) titleName = cleanInline(heading[2]);
      if (heading[1].length >= 2) inProfile = PROFILE_SECTION.test(heading[2]);
      continue;
    }
    if (!inProfile || /^\s{2,}|^\t/.test(line) || /^\s*\|/.test(line)) continue;
    const normalized = line.replace(/^\s*[-*+]\s+/, "").replace(/\*\*/g, "").trim();
    const match = FIELD_LINE.exec(normalized);
    if (!match) continue;
    const label = match[1].trim();
    const value = cleanInline(match[3]);
    if (isPlaceholder(value) || values.has(label) || fields.length >= MAX_FIELDS) continue;
    values.set(label, value);
    fields.push({ label, note: match[2] ? cleanInline(match[2]) : "", value: clip(value), line: index + 1 });
  }
  const baseName = fileName.replace(/\.(md|txt)$/i, "");
  const name =
    stripParentheticals(values.get("姓名") || "") ||
    stripParentheticals(frontName) ||
    stripParentheticals(titleName) ||
    baseName;
  const pick = (...labels) => {
    for (const label of labels) {
      if (values.get(label)) return clip(values.get(label));
    }
    return "";
  };
  const position = pick("角色定位", "定位");
  return {
    name,
    aliases: [...new Set([baseName, stripParentheticals(frontName), stripParentheticals(titleName)].filter(Boolean))],
    gender: pick("性别"),
    role: position || pick("角色功能", "功能"),
    identity: pick("身份标签", "身份", "身份与标签"),
    relationToLead: pick("与主角关系"),
    lead: /主角/.test(position) || /[（(]\s*主角\s*[)）]/.test(titleName),
    fields: fields.filter((field) => field.label !== "姓名"),
    sections: headings
      .filter((heading) => heading.level === 2)
      .map((heading) => ({ title: heading.text, line: heading.line })),
  };
}

export function parseRelations(text) {
  const lines = splitLines(text);
  const { headings, tables } = scanMarkdown(lines);
  const relations = [];
  let truncated = false;
  for (const table of tables) {
    const header = table.header;
    const a = columnIndex(header, [/角色\s*A|人物\s*A|^A$/i]);
    const b = columnIndex(header, [/角色\s*B|人物\s*B|^B$/i]);
    const typeIndex = columnIndex(header, [/关系类型/, /^关系$/, /类型/]);
    if (a < 0 || b < 0) {
      // 没写 A/B 列名时，只认前两列都叫「角色/人物」且有关系列的表。
      if (!(typeIndex >= 0 && /角色|人物/.test(header[0] || "") && /角色|人物/.test(header[1] || ""))) continue;
    }
    const left = a >= 0 ? a : 0;
    const right = b >= 0 ? b : 1;
    const stateIndex = columnIndex(header, [/当前状态/, /现状/, /^状态$/]);
    const changeIndex = columnIndex(header, [/变化节点/, /变化/, /节点/]);
    for (const row of table.rows) {
      const from = stripParentheticals(row.cells[left] || "");
      const to = stripParentheticals(row.cells[right] || "");
      if (isPlaceholder(from) || isPlaceholder(to) || from === to) continue;
      if (relations.length >= MAX_RELATION_ROWS) {
        truncated = true;
        break;
      }
      const cell = (index) => (index >= 0 && !isPlaceholder(row.cells[index]) ? clip(row.cells[index] || "") : "");
      relations.push({ from, to, type: cell(typeIndex), state: cell(stateIndex), change: cell(changeIndex), line: row.line });
    }
  }
  const conflicts = [];
  for (const heading of headings) {
    if (!/核心冲突|核心关系|驱动关系/.test(heading.text)) continue;
    const end = sectionEnd(headings, heading, lines.length);
    for (let index = heading.line; index < end; index += 1) {
      const item = /^\s*(?:[-*+]|\d+[.)、])\s+(.+)$/.exec(lines[index]);
      if (item && !isPlaceholder(cleanInline(item[1]))) {
        if (conflicts.length >= MAX_CONFLICTS) {
          truncated = true;
          break;
        }
        conflicts.push({ text: clip(cleanInline(item[1]), 200), line: index + 1 });
      }
    }
  }
  return { relations, conflicts, truncated };
}

function shortName(name) {
  const head = name.split(/[·・•]/)[0];
  return head.length >= 2 && head !== name ? head : "";
}

function buildPeople({ cards, relationDoc, relationsPath, snapshots }) {
  const nodes = [];
  const byKey = new Map();
  const register = (key, node) => {
    if (key && !byKey.has(key)) byKey.set(key, node);
  };
  let truncated = Boolean(relationDoc.truncated);
  for (const card of cards) {
    if (byKey.has(card.name)) continue;
    if (nodes.length >= MAX_NODES) {
      truncated = true;
      break;
    }
    const node = {
      id: `c${nodes.length + 1}`,
      name: card.name,
      hasCard: true,
      path: card.path,
      line: 1,
      gender: card.gender,
      role: card.role,
      identity: card.identity,
      relationToLead: card.relationToLead,
      fields: card.fields,
      sections: card.sections,
      lead: card.lead,
    };
    nodes.push(node);
    register(card.name, node);
    card.aliases.forEach((alias) => register(alias, node));
  }
  // 简称（「卡斯帕」对「卡斯帕·维尔」）最后登记，避免盖掉全名。
  for (const node of [...nodes]) register(shortName(node.name), node);

  const resolveNode = (rawName) => {
    const name = stripParentheticals(rawName);
    const found = byKey.get(name) || byKey.get(shortName(name));
    if (found) return found;
    if (nodes.length >= MAX_NODES) {
      truncated = true;
      return null;
    }
    const node = {
      id: `c${nodes.length + 1}`,
      name,
      hasCard: false,
      path: null,
      line: null,
      role: "",
      identity: "",
      relationToLead: "",
      fields: [],
      sections: [],
      lead: false,
    };
    nodes.push(node);
    register(name, node);
    return node;
  };

  const merged = new Map();
  for (const relation of relationDoc.relations) {
    const from = resolveNode(relation.from);
    const to = resolveNode(relation.to);
    if (!from || !to || from === to) continue;
    const key = [from.id, to.id].sort().join("|");
    const row = {
      type: relation.type,
      state: relation.state,
      change: relation.change,
      path: relationsPath,
      line: relation.line,
    };
    if (merged.has(key)) {
      merged.get(key).rows.push(row);
      continue;
    }
    merged.set(key, { id: `r${merged.size + 1}`, from: from.id, to: to.id, rows: [row], core: false });
  }
  const relations = [...merged.values()].map((relation) => ({
    ...relation,
    type: [...new Set(relation.rows.map((row) => row.type).filter(Boolean))].join(" / "),
  }));

  const keys = [...byKey.keys()].filter((key) => key.length >= 2).sort((left, right) => right.length - left.length);
  // 名字太多时不在冲突说明里逐个找人，冲突条目照样列出，只是不标到关系线上。
  const namesIn = (text) => {
    const ids = [];
    if (keys.length > MAX_NAME_KEYS) return ids;
    let rest = text;
    for (const key of keys) {
      if (!rest.includes(key)) continue;
      rest = rest.split(key).join("\u0000");
      const id = byKey.get(key).id;
      if (!ids.includes(id)) ids.push(id);
    }
    return ids;
  };
  // 「卡斯帕 ↔ 塞芙娜：她要他咬霍华德」只算冒号前点名的两人，说明里顺带提到的人不算这对冲突。
  const conflicts = relationDoc.conflicts.map((conflict) => {
    const named = namesIn(conflict.text.split(/[：:]/)[0]);
    const ids = named.length >= 2 ? named : namesIn(conflict.text);
    return { text: conflict.text, path: relationsPath, line: conflict.line, characters: ids };
  });
  for (const relation of relations) {
    relation.core = conflicts.some(
      (conflict) => conflict.characters.includes(relation.from) && conflict.characters.includes(relation.to),
    );
  }

  const degree = new Map(nodes.map((node) => [node.id, 0]));
  for (const relation of relations) {
    degree.set(relation.from, degree.get(relation.from) + 1);
    degree.set(relation.to, degree.get(relation.to) + 1);
  }
  let lead = nodes.find((node) => node.lead);
  if (!lead && nodes.length) {
    lead = [...nodes].sort(
      (left, right) =>
        degree.get(right.id) - degree.get(left.id) || Number(right.hasCard) - Number(left.hasCard),
    )[0];
  }
  for (const node of nodes) {
    node.lead = node === lead;
    node.degree = degree.get(node.id);
    const snapshot = [node.name, shortName(node.name)].map((key) => key && snapshots?.[key]).find(
      (value) => value && typeof value === "object" && !Array.isArray(value),
    );
    node.snapshot = snapshot
      ? Object.fromEntries(
          ["identity", "location", "goal", "state"]
            .filter((key) => typeof snapshot[key] === "string" && snapshot[key].trim())
            .map((key) => [key, clip(cleanInline(snapshot[key]))]),
        )
      : null;
    if (node.snapshot && !Object.keys(node.snapshot).length) node.snapshot = null;
  }
  return { characters: nodes, relations, conflicts, truncated };
}

/* ---------- 进程与伏笔 ---------- */

function threadTableRows(lines, scan, path, { statusColumn = false } = {}) {
  const threads = [];
  for (const table of scan.tables) {
    const heading = headingAt(scan.headings, table.line);
    const header = table.header;
    const idIndex = columnIndex(header, [/编号/, /^ID$/i, /伏笔\s*ID/i, /^id$/i]);
    const summaryIndex = columnIndex(header, [/^伏笔$/, /内容/, /摘要/, /伏笔/]);
    const plantedIndex = columnIndex(header, [/埋在/, /埋设/, /埋下/]);
    const plannedIndex = columnIndex(header, [/预计/, /计划回收/, /回收/, /收/]);
    const statusIndex = statusColumn ? columnIndex(header, [/^状态$/]) : -1;
    const importanceIndex = columnIndex(header, [/重要/, /优先/]);
    const looksLikeThreads = (heading && /伏笔|坑/.test(heading.text)) || header.some((cell) => /伏笔/.test(cell));
    if (!looksLikeThreads || summaryIndex < 0 || summaryIndex === idIndex) continue;
    for (const row of table.rows) {
      const summary = row.cells[summaryIndex] || "";
      if (isPlaceholder(summary)) continue;
      const idCell = idIndex >= 0 ? row.cells[idIndex] || "" : "";
      const plantedText = plantedIndex >= 0 ? row.cells[plantedIndex] || "" : "";
      const plannedText = plannedIndex >= 0 && plannedIndex !== plantedIndex ? row.cells[plannedIndex] || "" : "";
      threads.push({
        id: (/[A-Za-z]{1,4}-?\d+/.exec(idCell) || [idCell.trim()])[0],
        summary: clip(summary, 200),
        planted: firstChapter(plantedText) ?? chapterRange(plantedText)?.start ?? null,
        plantedText: isPlaceholder(plantedText) ? "" : plantedText,
        plannedChapter: resolutionChapter(plannedText),
        plannedText: isPlaceholder(plannedText) ? "" : clip(plannedText, 200),
        status: statusIndex >= 0 ? row.cells[statusIndex] || "" : "",
        importance: importanceIndex >= 0 ? row.cells[importanceIndex] || "" : "",
        notPlanted: /未埋/.test(idCell) || /未埋/.test(plantedText),
        path,
        line: row.line,
      });
    }
  }
  return threads;
}

function trackingThreads(state, path) {
  const raw = state?.foreshadow;
  // 映射写法用键当编号；数组写法缺编号时按位置补一个，避免几条没编号的伏笔被并成一条。
  const rows = Array.isArray(raw)
    ? raw.map((row, index) => [`#${index + 1}`, row])
    : raw && typeof raw === "object"
      ? Object.entries(raw)
      : [];
  return rows
    .filter(([, row]) => row && typeof row === "object" && typeof row.summary === "string")
    .map(([key, row]) => {
      const planted = Number.isSafeInteger(row.planted_chapter) ? row.planted_chapter : null;
      const planned = Number.isSafeInteger(row.planned_resolution_chapter) ? row.planned_resolution_chapter : null;
      return {
        id: typeof row.id === "string" && row.id.trim() ? row.id.trim() : key,
        summary: clip(cleanInline(row.summary), 200),
        planted,
        plantedText: planted ? `第${planted}章` : "",
        plannedChapter: planned,
        plannedText: planned ? `第${planned}章` : "",
        status: typeof row.status === "string" ? row.status : "",
        importance: typeof row.importance === "string" ? row.importance : "",
        notPlanted: false,
        tracked: true,
        path,
        line: null,
      };
    });
}

// 写作记录里的当前章已经写完：预计在这一章收、还没收，就算该收没收；只按正文文件推算时章节可能还在改，留一章余地。
export function threadCategory(thread, currentChapter, { committed = false } = {}) {
  const status = String(thread.status || "").trim();
  if ((RESOLVED_STATUS.test(status) && !NOT_YET_STATUS.test(status)) || DROPPED_STATUS.test(status)) return "closed";
  if (thread.notPlanted) return "unplanted";
  if (thread.planted !== null ? thread.planted > currentChapter : !thread.tracked && currentChapter === 0) {
    return "unplanted";
  }
  if (thread.plannedChapter === null) return "unscheduled";
  if (committed ? thread.plannedChapter <= currentChapter : thread.plannedChapter < currentChapter) return "overdue";
  return "open";
}

function characterPairs(value) {
  const text = [...value.replace(/[^\p{Script=Han}A-Za-z0-9]/gu, "")];
  return new Set(text.slice(1).map((character, index) => text[index] + character));
}

// 同一个编号、埋的章不同、内容又几乎没有共同字眼：卷纲里计划的和写作时登记的是两条伏笔，只是撞了号。
function differentThread(tracked, planned) {
  if (tracked.planted === null || planned.planted === null || tracked.planted === planned.planted) return false;
  const range = chapterRange(planned.plantedText);
  if (rangeContains(range, tracked.planted)) return false;
  // 提前或推迟几章埋很常见：隔得近只要有一处共同字眼就算同一条；隔得远要更多，内容短的门槛跟着降。
  const [left, right] = [characterPairs(tracked.summary), characterPairs(planned.summary)];
  const shared = [...left].filter((pair) => right.has(pair)).length;
  if (Math.abs(tracked.planted - planned.planted) <= 3) return shared === 0;
  return shared < Math.min(3, Math.ceil(Math.min(left.size, right.size) / 2));
}

// groups: [{ rows, scoped }]。卷纲里的编号可能每卷从 F001 重新排（scoped），
// 只有和写作记录、伏笔总表里的编号对得上时才合并，否则按「文件 + 编号」各算一条。
function mergeThreads(groups, currentChapter, options) {
  const merged = new Map();
  for (const { rows, scoped } of groups) for (const thread of rows) {
    const plainKey = thread.id || `${thread.path}:${thread.line}`;
    const numbered = merged.get(plainKey);
    const key = scoped && (!numbered || differentThread(numbered, thread)) ? `${thread.path}:${thread.id || thread.line}` : plainKey;
    const existing = merged.get(key);
    if (!existing) {
      merged.set(key, { ...thread, plannedNote: "" });
      continue;
    }
    // 写作记录里的状态和章号最准；卷纲里的预计文字更完整，而且其他设备也能打开 Markdown 原文。
    if (existing.planted === null && thread.planted !== null) {
      existing.planted = thread.planted;
      existing.plantedText = thread.plantedText;
    }
    if (!existing.plannedText) {
      existing.plannedText = thread.plannedText;
    } else if (thread.plannedText && thread.plannedText !== existing.plannedText && !existing.plannedNote) {
      existing.plannedNote = thread.plannedText;
    }
    if (existing.plannedChapter === null) existing.plannedChapter = thread.plannedChapter;
    if (!existing.status) existing.status = thread.status;
    if (!existing.importance) existing.importance = thread.importance;
    if (!/\.(md|txt)$/i.test(existing.path || "") && thread.line) {
      existing.path = thread.path;
      existing.line = thread.line;
    }
  }
  return [...merged.values()]
    .map((thread) => {
      const { notPlanted, tracked, ...rest } = thread;
      return { ...rest, category: threadCategory(thread, currentChapter, options) };
    })
    .sort(
      (left, right) =>
        CATEGORY_ORDER.indexOf(left.category) - CATEGORY_ORDER.indexOf(right.category) ||
        (left.plannedChapter ?? Infinity) - (right.plannedChapter ?? Infinity) ||
        (left.planted ?? Infinity) - (right.planted ?? Infinity) ||
        left.id.localeCompare(right.id, "zh-CN", { numeric: true }),
    );
}

function parseOutline(text, path) {
  const lines = splitLines(text);
  const scan = scanMarkdown(lines);
  const volumes = [];
  for (const table of scan.tables) {
    const header = table.header;
    if (!/^卷$|^卷号$|^分卷$/.test(header[0] || "") && columnIndex(header, [/卷名/]) < 0) continue;
    const nameIndex = columnIndex(header, [/卷名/, /名称/], 1);
    const wordsIndex = columnIndex(header, [/字数/]);
    const summaryIndex = columnIndex(header, [/核心事件/, /兑现/, /内容/]);
    for (const row of table.rows) {
      const number = parseNumber(String(row.cells[0] || "").replace(/^第|卷$/g, ""));
      if (!Number.isSafeInteger(number)) continue;
      volumes.push({
        number,
        name: isPlaceholder(row.cells[nameIndex]) ? "" : row.cells[nameIndex] || "",
        range: chapterRange(row.cells.join(" ")),
        words: wordsIndex >= 0 && !isPlaceholder(row.cells[wordsIndex]) ? row.cells[wordsIndex] : "",
        summary: summaryIndex >= 0 && !isPlaceholder(row.cells[summaryIndex]) ? clip(row.cells[summaryIndex], 160) : "",
        path,
        line: row.line,
      });
    }
  }
  if (!volumes.length) {
    for (const heading of scan.headings) {
      const match = new RegExp(`^第\\s*${NUMBER}\\s*卷\\s*[：:·\\s]?\\s*(.*)$`).exec(heading.text);
      if (!match || heading.level < 2) continue;
      const end = Math.min(sectionEnd(scan.headings, heading, lines.length), heading.line + 12);
      volumes.push({
        number: parseNumber(match[1]),
        name: match[2].trim(),
        range: chapterRange(lines.slice(heading.line - 1, end).join(" ")),
        words: "",
        summary: "",
        path,
        line: heading.line,
      });
    }
  }
  return volumes.filter((volume) => Number.isSafeInteger(volume.number));
}

function parseVolumeFile(text, path) {
  const lines = splitLines(text);
  const scan = scanMarkdown(lines);
  const title = scan.headings.find((heading) => heading.level === 1)?.text || "";
  const name = title
    .replace(/卷纲/g, "")
    .replace(new RegExp(`^[·:：\\s]*第\\s*${NUMBER}\\s*卷`), "")
    .replace(/^[·:：\s]+|[·:：\s]+$/g, "");
  const plotHeading =
    scan.headings.find((heading) => heading.level === 2 && /本卷剧情/.test(heading.text)) ||
    scan.headings.find((heading) => heading.level === 2 && /剧情/.test(heading.text));
  let rangeLine = lines.findIndex((line) => /章节范围/.test(line) && chapterRange(line));
  if (plotHeading && rangeLine + 1 >= plotHeading.line) rangeLine = -1;
  const segmentHeadings = scan.headings.filter((heading) =>
    plotHeading
      ? heading.level > plotHeading.level &&
        heading.line > plotHeading.line &&
        heading.line <= sectionEnd(scan.headings, plotHeading, lines.length) &&
        heading.level === plotHeading.level + 1
      : heading.level === 3 && /第.{1,4}段/.test(heading.text),
  );
  const segments = segmentHeadings.map((heading) => {
    const end = sectionEnd(scan.headings, heading, lines.length);
    const block = lines.slice(heading.line, end);
    const rangeText = block.find((line) => /章节范围/.test(line)) || heading.text;
    const code = /<!--\s*([A-Za-z]+\d*-\d+)\s*-->/.exec(heading.raw)?.[1] || "";
    const [label, ...rest] = heading.text.split(/[：:]/);
    return {
      title: heading.text,
      label: rest.length ? label.trim() : "",
      name: rest.length ? rest.join("：").trim() : heading.text,
      code,
      range: chapterRange(rangeText),
      path,
      line: heading.line,
    };
  });
  const beats = [];
  for (const heading of scan.headings) {
    if (!/情绪弧线|情绪节奏/.test(heading.text)) continue;
    const end = sectionEnd(scan.headings, heading, lines.length);
    for (const table of scan.tables) {
      if (table.line <= heading.line || table.line > end) continue;
      const chapterIndex = columnIndex(table.header, [/章/], 0);
      const moodIndex = columnIndex(table.header, [/情绪/], 1);
      const eventIndex = columnIndex(table.header, [/事件/, /触发/], 2);
      for (const row of table.rows) {
        const chapter = firstChapter(row.cells[chapterIndex]);
        if (chapter === null) continue;
        beats.push({
          chapter,
          mood: clip(row.cells[moodIndex] || "", 12),
          event: clip(row.cells[eventIndex] || "", 120),
          path,
          line: row.line,
        });
      }
    }
  }
  return {
    name,
    range: rangeLine >= 0 ? chapterRange(lines[rangeLine]) : null,
    rangeLine: rangeLine >= 0 ? rangeLine + 1 : null,
    segments,
    beats,
    threads: threadTableRows(lines, scan, path),
  };
}

function rangeContains(range, chapter) {
  return Boolean(range) && range.start <= chapter && chapter <= range.end;
}

function stageOf(range, currentChapter) {
  if (!range) return "unknown";
  if (currentChapter >= range.end) return "done";
  if (currentChapter > 0 && rangeContains(range, currentChapter + 1)) return "current";
  if (currentChapter > 0 && rangeContains(range, currentChapter)) return "current";
  return "upcoming";
}

/* ---------- 汇总 ---------- */

async function readJson(io, relativePath) {
  const text = await io.readText(relativePath);
  if (text === null) return null;
  try {
    const value = JSON.parse(text);
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

function visibleName(name) {
  return !name.startsWith(".") && !name.startsWith("_");
}

async function listCardFiles(io) {
  const files = [];
  const visit = async (directory, depth) => {
    const entries = (await io.listDirectory(directory)) || [];
    for (const entry of entries) {
      if (files.length >= MAX_CARD_FILES || !visibleName(entry.name)) continue;
      const relativePath = `${directory}/${entry.name}`;
      if (entry.type === "directory" && depth < 2) await visit(relativePath, depth + 1);
      else if (entry.type === "file" && /\.(md|txt)$/i.test(entry.name)) files.push({ relativePath, name: entry.name });
    }
  };
  await visit("设定/角色", 0);
  return files.sort((left, right) => left.relativePath.localeCompare(right.relativePath, "zh-CN", { numeric: true }));
}

async function latestChapterFile(io) {
  const entries = await io.listDirectory("正文");
  if (!entries) return null;
  let latest = 0;
  for (const entry of entries) {
    if (entry.type !== "file" || !visibleName(entry.name) || !/\.(md|txt)$/i.test(entry.name)) continue;
    const match = new RegExp(`^第\\s*${NUMBER}\\s*章`).exec(entry.name);
    const number = match ? parseNumber(match[1]) : null;
    if (Number.isSafeInteger(number) && number > latest) latest = number;
  }
  return latest;
}

// io.readText(相对项目的路径) 读不到返回 null；io.listDirectory(相对路径) 返回 [{name, type}] 或 null。
export async function buildStoryOverview({ project, name, io }) {
  const at = (relativePath) => joinPath(project, relativePath);
  const sources = {};

  const trackingPath = "追踪/_tracking-state.json";
  const tracking = await readJson(io, trackingPath);
  if (tracking) sources.tracking = at(trackingPath);

  const cardFiles = await listCardFiles(io);
  const cards = [];
  for (const file of cardFiles) {
    const text = await io.readText(file.relativePath);
    if (text === null) continue;
    cards.push({ ...parseCharacterCard(text, file.name), path: at(file.relativePath) });
  }
  if (cardFiles.length) sources.characters = at("设定/角色");
  const relationsText = await io.readText("设定/关系.md");
  if (relationsText !== null) sources.relations = at("设定/关系.md");
  const people = buildPeople({
    cards,
    relationDoc: relationsText === null ? { relations: [], conflicts: [] } : parseRelations(relationsText),
    relationsPath: sources.relations || null,
    snapshots: tracking?.characters || tracking?.character_snapshots || null,
  });

  let currentChapter = 0;
  let chapterSource = "none";
  const trackedChapter = [tracking?.last_committed_chapter, tracking?.last_chapter].find(
    (value) => Number.isSafeInteger(value) && value >= 0,
  );
  const fileChapter = await latestChapterFile(io);
  if (fileChapter !== null) sources.chapters = at("正文");
  if (trackedChapter !== undefined && (trackedChapter > 0 || !fileChapter)) {
    currentChapter = trackedChapter;
    chapterSource = trackedChapter > 0 ? "tracking" : "none";
  } else if (fileChapter) {
    currentChapter = fileChapter;
    chapterSource = "chapters";
  }

  const outlineText = await io.readText("大纲/大纲.md");
  if (outlineText !== null) sources.outline = at("大纲/大纲.md");
  const volumes = new Map();
  for (const volume of outlineText === null ? [] : parseOutline(outlineText, sources.outline)) {
    if (!volumes.has(volume.number)) volumes.set(volume.number, { ...volume, file: null, segments: [], beats: [] });
  }
  const outlineEntries = ((await io.listDirectory("大纲")) || [])
    .filter((entry) => entry.type === "file" && visibleName(entry.name))
    .map((entry) => ({ entry, match: new RegExp(`^卷纲[_\\-·\\s]*第?\\s*${NUMBER}\\s*卷.*\\.md$`, "i").exec(entry.name) }))
    .filter(({ match }) => match)
    .slice(0, MAX_VOLUME_FILES);
  const volumeThreads = [];
  sources.volumes = [];
  for (const { entry, match } of outlineEntries) {
    const number = parseNumber(match[1]);
    const text = await io.readText(`大纲/${entry.name}`);
    if (text === null || !Number.isSafeInteger(number)) continue;
    const path = at(`大纲/${entry.name}`);
    sources.volumes.push(path);
    const parsed = parseVolumeFile(text, path);
    const volume = volumes.get(number) || {
      number,
      name: "",
      range: null,
      words: "",
      summary: "",
      path,
      line: 1,
      file: null,
      segments: [],
      beats: [],
    };
    volume.file = path;
    if (parsed.name && (!volume.name || /待定|未起名|暂定/.test(volume.name))) volume.name = parsed.name;
    if (parsed.range) volume.range = parsed.range;
    if (!volume.range && parsed.segments.length) {
      const ranges = parsed.segments.map((segment) => segment.range).filter(Boolean);
      if (ranges.length) {
        volume.range = { start: Math.min(...ranges.map((r) => r.start)), end: Math.max(...ranges.map((r) => r.end)) };
      }
    }
    volume.segments = parsed.segments;
    volume.beats = parsed.beats;
    volumes.set(number, volume);
    volumeThreads.push(...parsed.threads);
  }
  if (!sources.volumes.length) delete sources.volumes;

  const orderedVolumes = [...volumes.values()].sort((left, right) => left.number - right.number);
  const target = currentChapter > 0 ? currentChapter + 1 : 1;
  const currentVolume =
    orderedVolumes.find((volume) => rangeContains(volume.range, target)) ||
    orderedVolumes.find((volume) => rangeContains(volume.range, currentChapter)) ||
    orderedVolumes.filter((volume) => volume.range && volume.range.start <= target).at(-1) ||
    orderedVolumes.find((volume) => volume.segments.length) ||
    orderedVolumes[0] ||
    null;
  const segments = orderedVolumes.flatMap((volume) =>
    volume.segments.map((segment) => ({
      ...segment,
      volume: volume.number,
      stage: stageOf(segment.range, currentChapter),
      beats: volume.beats.filter((beat) => rangeContains(segment.range, beat.chapter)),
    })),
  );
  const beats = orderedVolumes.flatMap((volume) =>
    volume.beats
      .filter((beat) => !volume.segments.some((segment) => rangeContains(segment.range, beat.chapter)))
      .map((beat) => ({ ...beat, volume: volume.number })),
  );

  const trackingThreadView = await io.readText("追踪/伏笔.md");
  const threadGroups = [{ rows: tracking ? trackingThreads(tracking, sources.tracking) : [], scoped: false }];
  if (trackingThreadView !== null) {
    const lines = splitLines(trackingThreadView);
    threadGroups.push({
      rows: threadTableRows(lines, scanMarkdown(lines), at("追踪/伏笔.md"), { statusColumn: true }),
      scoped: false,
    });
  }
  threadGroups.push({ rows: volumeThreads, scoped: true });
  const allThreads = mergeThreads(threadGroups, currentChapter, { committed: chapterSource === "tracking" });
  const threads = allThreads.slice(0, MAX_THREADS);

  return {
    project,
    title: (typeof tracking?.book_title === "string" && cleanInline(tracking.book_title)) || name,
    characters: people.characters,
    relations: people.relations,
    conflicts: people.conflicts,
    progress: {
      currentChapter,
      chapterSource,
      currentVolume: currentVolume?.number ?? null,
      volumes: orderedVolumes.map(({ segments: _segments, beats: _beats, ...volume }) => ({
        ...volume,
        stage: stageOf(volume.range, currentChapter),
        segmentCount: _segments.length,
      })),
      segments,
      beats,
    },
    threads,
    sources,
    truncated: people.truncated || allThreads.length > threads.length,
  };
}
