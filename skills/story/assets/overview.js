// 故事总览：把服务端整理好的人物、进程和伏笔画成三个标签页。只读，所有跳转都交回 app.js 打开原文件。
const SVG_NS = "http://www.w3.org/2000/svg";
const TABS = [
  { id: "people", label: "人物" },
  { id: "progress", label: "进程" },
  { id: "threads", label: "坑" },
];
const THREAD_CATEGORIES = [
  { id: "overdue", label: "该收没收", hint: "预计回收的那章已经写过了，还没写到回收。" },
  { id: "open", label: "已埋待收", hint: "已经埋下，等着在后面的章节收。" },
  { id: "unscheduled", label: "没定什么时候收", hint: "埋下了，还没定在哪一章收。" },
  { id: "unplanted", label: "还没埋", hint: "计划里有，正文还没写到。" },
  { id: "closed", label: "已收", hint: "已经回收，或决定不收了。" },
];
const STAGE_LABELS = { done: "写完了", current: "正在写", upcoming: "还没写", unknown: "还没定章节" };

const views = new Map();

function viewFor(project) {
  if (!views.has(project)) {
    views.set(project, { selected: null, explicit: false, peopleMode: "graph", volume: null, filter: "all" });
  }
  return views.get(project);
}

function h(tag, attributes = {}, ...children) {
  const element = document.createElement(tag);
  for (const [key, value] of Object.entries(attributes)) {
    if (value === null || value === undefined || value === false) continue;
    if (key === "className") element.className = value;
    else if (key === "dataset") Object.assign(element.dataset, value);
    else if (key.startsWith("on")) element.addEventListener(key.slice(2), value);
    else element.setAttribute(key, value === true ? "" : String(value));
  }
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    element.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return element;
}

function svg(tag, attributes = {}, ...children) {
  const element = document.createElementNS(SVG_NS, tag);
  for (const [key, value] of Object.entries(attributes)) {
    if (value === null || value === undefined || value === false) continue;
    element.setAttribute(key, String(value));
  }
  for (const child of children.flat()) {
    if (child === null || child === undefined) continue;
    element.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return element;
}

function empty(message) {
  return h("p", { className: "ov-empty" }, message);
}

function rangeText(range) {
  if (!range) return "";
  return range.start === range.end ? `第${range.start}章` : `第${range.start}-${range.end}章`;
}

function displayName(name) {
  if ([...name].length <= 6) return name;
  const head = name.split(/[·・•]/)[0];
  return head && head !== name ? head : `${[...name].slice(0, 5).join("")}…`;
}

function clipText(value, limit) {
  const characters = [...String(value || "")];
  return characters.length > limit ? `${characters.slice(0, limit).join("")}…` : characters.join("");
}

// 跳转按钮：能打开原文件时是按钮，其他设备打不开的文件（比如写作记录 JSON）只显示文字。
function sourceButton(context, path, line, label, className = "ov-link") {
  if (!path || !context.canOpen(path)) return null;
  return h(
    "button",
    { type: "button", className, onclick: () => context.openSource(path, line) },
    label,
  );
}

/* ---------- 人物 ---------- */

// 每个人的关系先按人分好组，布局排序和选中高亮都直接查表，不在比较函数里反复扫全部关系。
const relationIndex = new WeakMap();

function relationsOf(data, id) {
  if (!relationIndex.has(data)) {
    const index = new Map();
    for (const relation of data.relations) {
      for (const end of [relation.from, relation.to]) {
        if (!index.has(end)) index.set(end, []);
        index.get(end).push(relation);
      }
    }
    relationIndex.set(data, index);
  }
  return relationIndex.get(data).get(id) || [];
}

function layoutGraph(data) {
  const characters = data.characters;
  const lead = characters.find((character) => character.lead) || characters[0];
  const neighbors = new Set(
    relationsOf(data, lead.id).map((relation) => (relation.from === lead.id ? relation.to : relation.from)),
  );
  const byDegree = (left, right) => right.degree - left.degree || Number(right.hasCard) - Number(left.hasCard);
  let inner = characters.filter((character) => character !== lead && neighbors.has(character.id)).sort(byDegree);
  let outer = characters.filter((character) => character !== lead && !neighbors.has(character.id)).sort(byDegree);
  if (!inner.length) {
    inner = outer;
    outer = [];
  }
  const width = outer.length ? 1000 : 920;
  const height = outer.length ? 720 : 540;
  const center = { x: width / 2, y: height / 2 };
  const positions = new Map([[lead.id, center]]);
  const ring = (nodes, radiusX, radiusY, offset = 0, stagger = 0) => {
    nodes.forEach((node, index) => {
      const angle = -Math.PI / 2 + offset + (index / nodes.length) * Math.PI * 2;
      const scale = stagger && index % 2 ? 1 - stagger : 1;
      positions.set(node.id, {
        x: center.x + Math.cos(angle) * radiusX * scale,
        y: center.y + Math.sin(angle) * radiusY * scale,
        angle,
      });
    });
  };
  const crowded = inner.length > 10 ? 0.16 : 0;
  ring(inner, outer.length ? 320 : 360, outer.length ? 205 : 205, 0, crowded);
  // 外圈的人尽量放在和他有关系的内圈人物外侧，线不至于横穿整张图。
  const anchors = new Map(
    outer.map((node) => {
      const linked = relationsOf(data, node.id)
        .map((relation) => positions.get(relation.from === node.id ? relation.to : relation.from))
        .find((position) => position && position.angle !== undefined);
      return [node.id, linked ? (linked.angle + Math.PI * 2.5) % (Math.PI * 2) : Math.PI * 2];
    }),
  );
  outer.sort((left, right) => anchors.get(left.id) - anchors.get(right.id));
  ring(outer, 450, 315, inner.length ? Math.PI / Math.max(inner.length, 2) / 2 : 0);
  return { width, height, positions, lead };
}

function nodeSize(character) {
  const label = displayName(character.name);
  const fontSize = character.lead ? 20 : 17;
  return {
    label,
    fontSize,
    width: Math.max(64, [...label].length * fontSize + (character.lead ? 36 : 26)),
    height: character.lead ? 46 : 38,
  };
}

function renderGraph(data, view, context, onSelect) {
  const { width, height, positions, lead } = layoutGraph(data);
  const layoutLead = lead.id;
  const edges = svg("g", { class: "ov-edges" });
  const labels = svg("g", { class: "ov-edge-labels" });
  for (const relation of data.relations) {
    const from = positions.get(relation.from);
    const to = positions.get(relation.to);
    if (!from || !to) continue;
    edges.append(
      svg("line", {
        class: relation.core ? "ov-edge is-core" : "ov-edge",
        x1: from.x, y1: from.y, x2: to.x, y2: to.y,
        "data-from": relation.from, "data-to": relation.to,
      }),
    );
    if (!relation.type) continue;
    // 标签横排、只留前几个字，放在离中心稍远的位置；完整说法在悬停提示和右侧详情里。
    const ratio = from === positions.get(layoutLead) ? 0.58 : to === positions.get(layoutLead) ? 0.42 : 0.5;
    const x = from.x + (to.x - from.x) * ratio;
    const y = from.y + (to.y - from.y) * ratio;
    const text = clipText(relation.type.split(/[（(/]/)[0].trim() || relation.type, 6);
    const labelWidth = [...text].length * 14 + 16;
    labels.append(
      svg(
        "g",
        {
          class: "ov-edge-label",
          transform: `translate(${x.toFixed(1)} ${y.toFixed(1)})`,
          "data-from": relation.from,
          "data-to": relation.to,
        },
        svg("rect", { x: -labelWidth / 2, y: -11, width: labelWidth, height: 22, rx: 11 }),
        svg("text", { "text-anchor": "middle", "dominant-baseline": "central" }, text),
        svg("title", {}, relation.type),
      ),
    );
  }
  const nodes = svg("g", { class: "ov-nodes" });
  for (const character of data.characters) {
    const position = positions.get(character.id);
    if (!position) continue;
    const size = nodeSize(character);
    const relationCount = relationsOf(data, character.id).length;
    const node = svg(
      "g",
      {
        class: `ov-node${character.lead ? " is-lead" : ""}${character.hasCard ? "" : " is-missing"}`,
        transform: `translate(${position.x.toFixed(1)} ${position.y.toFixed(1)})`,
        tabindex: 0,
        role: "button",
        "data-id": character.id,
        "aria-label": `${character.name}${character.lead ? "（主角）" : ""}，${relationCount} 条关系${character.hasCard ? "" : "，还没有人物卡"}`,
      },
      svg("rect", { x: -size.width / 2, y: -size.height / 2, width: size.width, height: size.height, rx: size.height / 2 }),
      svg("text", { "text-anchor": "middle", "dominant-baseline": "central", "font-size": size.fontSize }, size.label),
      svg("title", {}, character.name),
    );
    node.addEventListener("click", () => onSelect(character.id));
    node.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        onSelect(character.id);
      }
    });
    nodes.append(node);
  }
  const graph = svg(
    "svg",
    {
      class: "ov-graph",
      viewBox: `0 0 ${width} ${height}`,
      role: "group",
      "aria-label": `人物关系图，共 ${data.characters.length} 人、${data.relations.length} 条关系`,
    },
    edges,
    labels,
    nodes,
  );
  return h("div", { className: "ov-graph-scroll", tabindex: 0, "aria-label": "人物关系图，可以左右拖动查看" }, graph);
}

function syncGraphSelection(root, data, selected, explicit) {
  const graph = root.querySelector(".ov-graph");
  if (!graph) return;
  const linked = new Set([selected]);
  for (const relation of relationsOf(data, selected)) {
    linked.add(relation.from);
    linked.add(relation.to);
  }
  graph.classList.toggle("has-selection", Boolean(selected) && explicit);
  graph.querySelectorAll(".ov-node").forEach((node) => {
    node.classList.toggle("is-selected", node.dataset.id === selected);
    node.classList.toggle("is-linked", linked.has(node.dataset.id));
    node.setAttribute("aria-pressed", String(node.dataset.id === selected));
  });
  graph.querySelectorAll(".ov-edge, .ov-edge-label").forEach((edge) => {
    const active = edge.dataset.from === selected || edge.dataset.to === selected;
    edge.classList.toggle("is-active", active);
  });
}

function definitionList(rows) {
  const filled = rows.filter(([, value]) => value);
  if (!filled.length) return null;
  return h("dl", { className: "ov-facts" }, filled.map(([label, value]) => [h("dt", {}, label), h("dd", {}, value)]));
}

function renderDetail(data, character, context, onSelect) {
  const nameOf = (id) => data.characters.find((item) => item.id === id)?.name || "";
  const badges = h(
    "span",
    { className: "ov-badges" },
    character.lead ? h("span", { className: "ov-badge is-lead" }, "主角") : null,
    character.hasCard ? null : h("span", { className: "ov-badge is-missing" }, "还没有人物卡"),
  );
  const shownLabels = new Set(["性别", "角色定位", "定位", "角色功能", "功能", "身份标签", "身份", "身份与标签", "与主角关系"]);
  const extraFields = character.fields.filter((field) => !shownLabels.has(field.label));
  const relations = relationsOf(data, character.id);
  const snapshot = character.snapshot;
  return h(
    "div",
    { className: "ov-detail-body" },
    h("header", {}, h("h3", { id: "overviewDetailName" }, character.name), badges),
    definitionList([
      ["身份", character.identity || snapshot?.identity || ""],
      ["定位", character.role],
      ["与主角", character.relationToLead],
      ["性别", character.gender],
    ]),
    snapshot
      ? h(
          "section",
          { className: "ov-snapshot" },
          h("h4", {}, "写到最新一章时"),
          definitionList([
            ["在哪", snapshot.location],
            ["想要", snapshot.goal],
            ["状态", snapshot.state],
          ]),
        )
      : null,
    h(
      "section",
      { className: "ov-detail-relations" },
      h("h4", {}, relations.length ? `关系 · ${relations.length}` : "关系"),
      relations.length
        ? h(
            "ul",
            {},
            relations.map((relation) => {
              const otherId = relation.from === character.id ? relation.to : relation.from;
              return h(
                "li",
                {},
                h(
                  "div",
                  { className: "ov-relation-head" },
                  h("button", { type: "button", className: "ov-person-link", onclick: () => onSelect(otherId) }, nameOf(otherId)),
                  relation.type ? h("span", { className: "ov-relation-type" }, relation.type) : null,
                  relation.core ? h("span", { className: "ov-badge is-core" }, "核心冲突") : null,
                ),
                relation.rows.map((row) =>
                  h(
                    "div",
                    { className: "ov-relation-row" },
                    row.state ? h("p", {}, row.state) : null,
                    row.change ? h("p", { className: "ov-muted" }, `变化：${row.change}`) : null,
                    sourceButton(context, row.path, row.line, "在关系表里看"),
                  ),
                ),
              );
            }),
          )
        : h("p", { className: "ov-muted" }, "关系表里还没有和 TA 有关的行。"),
    ),
    extraFields.length
      ? h(
          "details",
          { className: "ov-more-fields" },
          h("summary", {}, "人物卡里的其他内容"),
          definitionList(extraFields.map((field) => [field.label, field.value])),
        )
      : null,
    character.hasCard
      ? sourceButton(context, character.path, character.line, "打开人物卡", "secondary-button ov-open-card")
      : h("p", { className: "ov-muted" }, "可以在「设定/角色」里给 TA 补一张人物卡。"),
  );
}

function renderGroupedList(data, onSelect) {
  const nameOf = (id) => data.characters.find((item) => item.id === id)?.name || "";
  const ordered = [...data.characters]
    .filter((character) => character.degree > 0)
    .sort((left, right) => Number(right.lead) - Number(left.lead) || right.degree - left.degree);
  if (!ordered.length) return empty("关系表里还没有记下人物之间的关系。");
  return h(
    "div",
    { className: "ov-grouped" },
    ordered.map((character) =>
      h(
        "section",
        { className: "ov-group" },
        h(
          "h4",
          {},
          h("button", { type: "button", className: "ov-person-link", onclick: () => onSelect(character.id, { focusDetail: true }) }, character.name),
          character.lead ? h("span", { className: "ov-badge is-lead" }, "主角") : null,
        ),
        h(
          "ul",
          {},
          relationsOf(data, character.id).map((relation) => {
            const otherId = relation.from === character.id ? relation.to : relation.from;
            const state = relation.rows.map((row) => row.state).filter(Boolean).join("；");
            return h(
              "li",
              {},
              h("button", { type: "button", className: "ov-person-link", onclick: () => onSelect(otherId, { focusDetail: true }) }, nameOf(otherId)),
              relation.type ? h("span", { className: "ov-relation-type" }, relation.type) : null,
              state ? h("span", { className: "ov-muted" }, state) : null,
            );
          }),
        ),
      ),
    ),
  );
}

function renderPeople(root, data, view, context) {
  if (!data.characters.length) {
    return empty("还没有人物卡和关系表。在「设定/角色」里建人物卡、在「设定/关系.md」里写下关系后，这里会画出谁和谁是什么关系。");
  }
  if (!view.selected || !data.characters.some((character) => character.id === view.selected)) {
    view.selected = (data.characters.find((character) => character.lead) || data.characters[0]).id;
  }
  const detail = h("aside", { className: "ov-detail", "aria-labelledby": "overviewDetailName" });
  const section = h("section", { className: "ov-people" });
  const select = (id, { focusDetail = false, initial = false } = {}) => {
    view.selected = id;
    // 首次画出来时不朗读整张卡；作者自己点了人之后，详情变化才播报。
    if (!initial) {
      view.explicit = true;
      detail.setAttribute("aria-live", "polite");
    }
    const character = data.characters.find((item) => item.id === id);
    detail.replaceChildren(renderDetail(data, character, context, select));
    syncGraphSelection(section, data, id, view.explicit);
    section.querySelectorAll(".ov-card").forEach((card) => {
      card.setAttribute("aria-pressed", String(card.dataset.id === id));
    });
    if (focusDetail) detail.scrollIntoView({ block: "nearest", behavior: "smooth" });
  };
  const modeButton = (mode, label) =>
    h(
      "button",
      {
        type: "button",
        dataset: { focus: `mode-${mode}` },
        "aria-pressed": String(view.peopleMode === mode),
        onclick: () => {
          if (view.peopleMode === mode) return;
          view.peopleMode = mode;
          context.rerender();
        },
      },
      label,
    );
  const toolbar = h(
    "div",
    { className: "ov-toolbar" },
    h("div", { className: "mode-switch", role: "group", "aria-label": "人物关系的看法" }, modeButton("graph", "关系图"), modeButton("list", "按人物列出")),
    h("span", { className: "ov-muted" }, `${data.characters.length} 人 · ${data.relations.length} 条关系`),
  );
  const main = h(
    "div",
    { className: "ov-people-main" },
    data.relations.length
      ? view.peopleMode === "graph"
        ? renderGraph(data, view, context, select)
        : renderGroupedList(data, select)
      : empty("关系表里还没有记下人物之间的关系。在「设定/关系.md」的关系总览表里写好后，这里会画出关系图。"),
    detail,
  );
  const cards = data.characters.filter((character) => character.hasCard);
  const missing = data.characters.filter((character) => !character.hasCard);
  const wall = h(
    "section",
    { className: "ov-wall-section" },
    h("h3", {}, `人物卡 · ${cards.length}`),
    cards.length
      ? h(
          "div",
          { className: "ov-card-wall" },
          [...cards]
            .sort((left, right) => Number(right.lead) - Number(left.lead) || right.degree - left.degree)
            .map((character) =>
              h(
                "button",
                {
                  type: "button",
                  className: `ov-card${character.lead ? " is-lead" : ""}`,
                  dataset: { id: character.id },
                  "aria-pressed": "false",
                  onclick: () => select(character.id, { focusDetail: true }),
                },
                h("strong", {}, character.name),
                character.identity ? h("span", { className: "ov-card-identity" }, character.identity) : null,
                character.role ? h("span", { className: "ov-card-role" }, character.role) : null,
              ),
            ),
        )
      : empty("「设定/角色」里还没有人物卡。"),
    missing.length
      ? h(
          "p",
          { className: "ov-missing-list" },
          h("span", { className: "ov-muted" }, "关系表里提到、还没有人物卡的："),
          missing.map((character) =>
            h("button", { type: "button", className: "ov-person-link", onclick: () => select(character.id, { focusDetail: true }) }, character.name),
          ),
        )
      : null,
  );
  const conflicts = data.conflicts.length
    ? h(
        "section",
        { className: "ov-conflicts" },
        h("h3", {}, "核心冲突"),
        h(
          "ul",
          {},
          data.conflicts.map((conflict) =>
            h("li", {}, h("span", {}, conflict.text), sourceButton(context, conflict.path, conflict.line, "看原文")),
          ),
        ),
      )
    : null;
  section.append(toolbar, main, conflicts || "", wall);
  root.append(section);
  select(view.selected, { initial: true });
  // 手机上关系图比屏幕宽，先把主角所在的中间部分滚进视野。
  const scroller = section.querySelector(".ov-graph-scroll");
  if (scroller) scroller.scrollLeft = (scroller.scrollWidth - scroller.clientWidth) / 2;
}

/* ---------- 进程 ---------- */

function renderBanner(data) {
  const progress = data.progress;
  const current = progress.currentChapter;
  const volume = progress.volumes.find((item) => item.number === progress.currentVolume);
  const segment = progress.segments.find((item) => item.stage === "current" && item.volume === progress.currentVolume);
  const lines = [];
  if (volume) lines.push(`第${volume.number}卷${volume.name ? (/^[（(【[]/.test(volume.name) ? volume.name : `《${volume.name}》`) : ""}${volume.range ? `（${rangeText(volume.range)}）` : ""}`);
  if (segment) lines.push(`正在写${segment.label || "这一段"}「${segment.name}」${segment.range ? `（${rangeText(segment.range)}）` : ""}`);
  const source = progress.chapterSource === "tracking" ? "按写作记录" : progress.chapterSource === "chapters" ? "按正文里最新一章的文件" : "";
  return h(
    "div",
    { className: "ov-banner", dataset: { state: current ? "writing" : "planning" } },
    h("span", { className: "eyebrow" }, "现在写到哪"),
    h("strong", {}, current ? `已写到第 ${current} 章` : "还在规划，没开始写正文"),
    lines.length ? h("p", {}, lines.join(" · ")) : null,
    h("p", { className: "ov-muted" }, [current ? `下一章是第 ${current + 1} 章` : "", source].filter(Boolean).join(" · ")),
  );
}

function renderProgress(root, data, view, context) {
  const progress = data.progress;
  if (view.volume === null || !progress.volumes.some((volume) => volume.number === view.volume)) {
    view.volume = progress.currentVolume ?? progress.volumes[0]?.number ?? null;
  }
  const volumeList = progress.volumes.length
    ? h(
        "ol",
        { className: "ov-volumes" },
        progress.volumes.map((volume) =>
          h(
            "li",
            { dataset: { stage: volume.stage } },
            h(
              "button",
              {
                type: "button",
                className: "ov-volume",
                dataset: { focus: `volume-${volume.number}` },
                "aria-pressed": String(volume.number === view.volume),
                onclick: () => {
                  view.volume = volume.number;
                  context.rerender();
                },
              },
              h("span", { className: "ov-volume-number" }, `第${volume.number}卷`),
              h("strong", {}, volume.name || "还没起名"),
              h(
                "span",
                { className: "ov-muted" },
                [rangeText(volume.range), volume.words, volume.segmentCount ? `${volume.segmentCount} 段剧情` : ""].filter(Boolean).join(" · "),
              ),
              h("span", { className: "ov-stage" }, STAGE_LABELS[volume.stage]),
            ),
            sourceButton(context, volume.file || volume.path, volume.file ? 1 : volume.line, volume.file ? "打开卷纲" : "在大纲里看"),
          ),
        ),
      )
    : empty("大纲里还没有分卷。在「大纲/大纲.md」写好分卷表后，这里会列出每一卷。");
  const selected = progress.volumes.find((volume) => volume.number === view.volume);
  const segments = progress.segments.filter((segment) => segment.volume === view.volume);
  const beats = progress.beats.filter((beat) => beat.volume === view.volume);
  const beatChip = (beat) =>
    h("span", { className: "ov-beat", title: beat.event || "" }, `第${beat.chapter}章 · ${beat.mood || "转折"}`);
  const timeline = segments.length
    ? h(
        "ol",
        { className: "ov-segments" },
        segments.map((segment) => {
          const canOpen = context.canOpen(segment.path);
          const body = [
            h("span", { className: "ov-segment-dot", "aria-hidden": "true" }),
            h(
              "span",
              { className: "ov-segment-text" },
              h("span", { className: "ov-segment-meta" }, [segment.label, rangeText(segment.range)].filter(Boolean).join(" · ")),
              h("strong", {}, segment.name),
              segment.beats.length ? h("span", { className: "ov-beats" }, segment.beats.map(beatChip)) : null,
            ),
            h("span", { className: "ov-stage" }, STAGE_LABELS[segment.stage]),
          ];
          return h(
            "li",
            { dataset: { stage: segment.stage } },
            canOpen
              ? h("button", { type: "button", className: "ov-segment", onclick: () => context.openSource(segment.path, segment.line) }, body)
              : h("div", { className: "ov-segment" }, body),
          );
        }),
      )
    : empty(
        selected?.file
          ? "这一卷的卷纲里还没拆剧情段。在卷纲的「本卷剧情」里写好剧情段后，这里会排出时间线。"
          : "这一卷还没有卷纲。写好卷纲和剧情段后，这里会排出时间线。",
      );
  root.append(
    h(
      "section",
      { className: "ov-progress" },
      renderBanner(data),
      h(
        "div",
        { className: "ov-progress-grid" },
        h("section", { className: "ov-volume-section" }, h("h3", {}, "分卷"), volumeList),
        h(
          "section",
          { className: "ov-timeline" },
          h("h3", {}, selected ? `第${selected.number}卷的剧情段` : "剧情段"),
          timeline,
          beats.length
            ? h("div", { className: "ov-loose-beats" }, h("span", { className: "ov-muted" }, "重点情绪章节："), beats.map(beatChip))
            : null,
        ),
      ),
    ),
  );
}

/* ---------- 坑 ---------- */

function threadMeta(thread) {
  const planted = thread.plantedText ? `${thread.plantedText}埋` : "埋的位置没写";
  const planned = thread.plannedText ? `预计${/^第/.test(thread.plannedText) ? " " : "："}${thread.plannedText}` : "还没定什么时候收";
  return `${planted} → ${planned}`;
}

function renderThreads(root, data, view, context) {
  if (!data.threads.length) {
    root.append(empty("还没有记下伏笔。在卷纲的「本卷伏笔」表里登记，或开始写正文后由写作记录整理，这里会按状态列出。"));
    return;
  }
  const counts = Object.fromEntries(THREAD_CATEGORIES.map((category) => [category.id, 0]));
  data.threads.forEach((thread) => {
    counts[thread.category] += 1;
  });
  if (view.filter !== "all" && !counts[view.filter]) view.filter = "all";
  const chip = (id, label, count) =>
    h(
      "button",
      {
        type: "button",
        className: "ov-chip",
        dataset: { category: id, focus: `chip-${id}` },
        "aria-pressed": String(view.filter === id),
        onclick: () => {
          view.filter = id;
          context.rerender();
        },
      },
      label,
      h("b", {}, count),
    );
  const filters = h(
    "div",
    { className: "ov-chips", role: "group", "aria-label": "按状态筛选伏笔" },
    chip("all", "全部", data.threads.length),
    THREAD_CATEGORIES.filter((category) => counts[category.id]).map((category) => chip(category.id, category.label, counts[category.id])),
  );
  const groups = THREAD_CATEGORIES.filter(
    (category) => counts[category.id] && (view.filter === "all" || view.filter === category.id),
  ).map((category) =>
    h(
      "section",
      { className: "ov-thread-group", dataset: { category: category.id } },
      h("h3", {}, category.label, h("b", {}, counts[category.id])),
      h("p", { className: "ov-muted" }, category.hint),
      h(
        "ul",
        {},
        data.threads
          .filter((thread) => thread.category === category.id)
          .map((thread) => {
            const body = [
              thread.id ? h("span", { className: "ov-thread-id" }, thread.id) : null,
              h(
                "span",
                { className: "ov-thread-text" },
                h("strong", {}, thread.summary),
                h("span", { className: "ov-muted" }, threadMeta(thread)),
                thread.plannedNote ? h("span", { className: "ov-muted" }, `卷纲里写的：${thread.plannedNote}`) : null,
              ),
              h(
                "span",
                { className: "ov-badges" },
                thread.importance ? h("span", { className: "ov-badge" }, `重要度 ${thread.importance}`) : null,
                category.id === "closed" && thread.status ? h("span", { className: "ov-badge" }, thread.status) : null,
              ),
            ];
            return h(
              "li",
              {},
              context.canOpen(thread.path)
                ? h(
                    "button",
                    {
                      type: "button",
                      className: "ov-thread",
                      title: "打开记下这个伏笔的地方",
                      onclick: () => context.openSource(thread.path, thread.line),
                    },
                    body,
                  )
                : h("div", { className: "ov-thread" }, body),
            );
          }),
      ),
    ),
  );
  root.append(h("section", { className: "ov-threads" }, filters, groups));
}

/* ---------- 外壳 ---------- */

function tabCount(data, tab) {
  if (tab === "people") return data.characters.length;
  if (tab === "threads") return data.threads.filter((thread) => thread.category !== "closed").length;
  return null;
}

export function renderOverview(root, data, context) {
  const view = viewFor(data.project);
  const tab = TABS.some((item) => item.id === context.tab) ? context.tab : "people";
  const panel = h("div", {
    id: "overviewTabPanel",
    className: "overview-body",
    role: "tabpanel",
    tabindex: "0",
    "aria-labelledby": `overviewTab-${tab}`,
  });
  const tabs = h(
    "div",
    { className: "overview-tabs", role: "tablist", "aria-label": "故事总览" },
    TABS.map((item) => {
      const count = tabCount(data, item.id);
      return h(
        "button",
        {
          type: "button",
          role: "tab",
          id: `overviewTab-${item.id}`,
          "aria-selected": String(item.id === tab),
          "aria-controls": "overviewTabPanel",
          tabindex: item.id === tab ? "0" : "-1",
          dataset: { tab: item.id },
          onclick: () => context.onTab(item.id, { focus: true }),
          onkeydown: (event) => {
            if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
            event.preventDefault();
            const index = TABS.findIndex((entry) => entry.id === item.id);
            const next =
              event.key === "Home" ? 0 : event.key === "End" ? TABS.length - 1 : (index + (event.key === "ArrowRight" ? 1 : -1) + TABS.length) % TABS.length;
            context.onTab(TABS[next].id, { focus: true });
          },
        },
        item.label,
        count ? h("b", {}, count) : null,
      );
    }),
  );
  const header = h(
    "header",
    { className: "overview-header" },
    h(
      "button",
      { type: "button", className: "overview-back", onclick: context.onClose, "aria-label": "关闭故事总览" },
      svg("svg", { viewBox: "0 0 24 24", "aria-hidden": "true" }, svg("path", { d: "m15 5-7 7 7 7" })),
      h("span", {}, "返回"),
    ),
    h("div", { className: "overview-heading" }, h("span", { className: "eyebrow" }, "故事总览"), h("h2", { id: "overviewTitle" }, data.title)),
  );
  // 重画会换掉整块内容：先记住焦点在哪个按钮上（data-focus），画完再把焦点放回同一个按钮。
  const rerender = () => {
    const scroll = panel.scrollTop;
    const active = document.activeElement;
    const focusKey = panel.contains(active) ? active.closest("[data-focus]")?.dataset.focus : null;
    panel.replaceChildren();
    if (data.truncated) {
      panel.append(h("p", { className: "ov-notice", role: "note" }, "资料太多，这里只整理了前面一部分；完整内容请打开对应的原文件查看。"));
    }
    if (tab === "people") renderPeople(panel, data, view, { ...context, rerender });
    else if (tab === "progress") renderProgress(panel, data, view, { ...context, rerender });
    else renderThreads(panel, data, view, { ...context, rerender });
    panel.scrollTop = scroll;
    if (focusKey) {
      [...panel.querySelectorAll("[data-focus]")].find((element) => element.dataset.focus === focusKey)?.focus({ preventScroll: true });
    }
  };
  root.replaceChildren(header, tabs, panel);
  rerender();
  if (context.focusTab) root.querySelector(`#overviewTab-${tab}`)?.focus();
}

export function renderOverviewMessage(root, title, message, onClose) {
  root.replaceChildren(
    h(
      "header",
      { className: "overview-header" },
      h(
        "button",
        { type: "button", className: "overview-back", onclick: onClose, "aria-label": "关闭故事总览" },
        svg("svg", { viewBox: "0 0 24 24", "aria-hidden": "true" }, svg("path", { d: "m15 5-7 7 7 7" })),
        h("span", {}, "返回"),
      ),
      h("div", { className: "overview-heading" }, h("span", { className: "eyebrow" }, "故事总览"), h("h2", { id: "overviewTitle" }, title)),
    ),
    h("div", { className: "overview-body" }, empty(message)),
  );
}

window.StoryOverview = { render: renderOverview, message: renderOverviewMessage };
