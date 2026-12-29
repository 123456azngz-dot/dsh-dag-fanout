window.__ModuleLoader__.load({
  id: "dsh-dag-fanout",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
    const React = require("react");
    const { useEffect, useState, useCallback } = React;
    const h = React.createElement;

    const TAB_ID = "dsh-dag-fanout";
    const API = "/dsh-dag-fanout";

    const css = {
      root: "df-root", list: "df-list", row: "df-row", dot: "df-dot", detail: "df-detail",
      pre: "df-pre", muted: "df-muted", err: "df-err", bar: "df-bar", btn: "df-btn", chip: "df-chip"
    };
    const styleText = [
      ".df-root{font-size:12px;padding:8px;display:flex;flex-direction:column;gap:8px;color:inherit}",
      ".df-bar{display:flex;gap:6px;align-items:center}",
      ".df-btn{cursor:pointer;border:1px solid rgba(128,128,128,.4);background:transparent;color:inherit;border-radius:6px;padding:2px 8px;font-size:12px}",
      ".df-btn:disabled{opacity:.4;cursor:default}",
      ".df-list{display:flex;flex-direction:column;gap:2px}",
      ".df-row{display:flex;align-items:center;gap:6px;padding:4px 6px;border-radius:6px;cursor:pointer}",
      ".df-row:hover{background:rgba(128,128,128,.12)}",
      ".df-row.sel{background:rgba(60,120,255,.16)}",
      ".df-dot{width:8px;height:8px;border-radius:50%;flex:none}",
      ".df-chip{margin-left:auto;font-size:11px;opacity:.65;flex:none}",
      ".df-muted{opacity:.6}",
      ".df-err{color:#d64545}",
      ".df-detail{border-top:1px solid rgba(128,128,128,.25);padding-top:6px}",
      ".df-pre{white-space:pre-wrap;word-break:break-word;max-height:50vh;overflow:auto;background:rgba(128,128,128,.08);border-radius:6px;padding:6px;font-size:11px;line-height:1.5}",
    ].join("");

    function dotColor(status) {
      if (status === "ok" || status === "done") return "#3fb950";
      if (status === "running") return "#e3b341";
      if (status && (status.indexOf("stopped") === 0 || status === "cancelled")) return "#d29922";
      if (status === "failed" || (status && status.indexOf("fail") >= 0)) return "#f85149";
      return "#8b949e";
    }
    function fmtDur(ms) {
      if (ms == null) return "—";
      return (ms / 1000).toFixed(1) + "s";
    }
    async function jget(path) {
      const res = await fetch(API + path, { credentials: "same-origin" });
      if (!res.ok) throw new Error("HTTP " + res.status);
      return res.json();
    }

    function RunList(props) {
      const rows = props.runs;
      if (!rows.length) return h("div", { className: css.muted }, "还没有运行记录。在对话里调用 dag_run 后这里会出现。");
      return h("div", { className: css.list }, rows.map(function (r) {
        return h("div", {
          key: r.runId,
          className: css.row + (props.selected === r.runId ? " sel" : ""),
          onClick: function () { props.onSelect(r.runId); }
        }, [
          h("span", { key: "d", className: css.dot, style: { background: dotColor(r.status) } }),
          h("span", { key: "id" }, r.runId.replace(/^(run|deb|work)-\d{8}-\d{6}-/, "$1-…")),
          h("span", { key: "c", className: css.chip }, r.status || "?")
        ]);
      }));
    }

    function NodeList(props) {
      const nodes = props.nodes || [];
      if (!nodes.length) return h("div", { className: css.muted }, "这个 run 还没有节点产物。");
      return h("div", { className: css.list }, nodes.map(function (n) {
        return h("div", {
          key: n.id,
          className: css.row + (props.selected === n.id ? " sel" : ""),
          onClick: function () { props.onSelect(n.id); }
        }, [
          h("span", { key: "d", className: css.dot, style: { background: dotColor(n.status) } }),
          h("span", { key: "id" }, n.label ? n.label + " (" + n.id + ")" : n.id),
          h("span", { key: "c", className: css.chip }, fmtDur(n.elapsedMs))
        ]);
      }));
    }

    function DagPanel() {
      const st = useState({ phase: "runs", runs: [], nodes: [], runId: null, nodeId: null, manifest: null, output: null, hasReport: false, error: null });
      const state = st[0];
      const setState = st[1];
      const patch = useCallback(function (p) { setState(function (s) { return Object.assign({}, s, p); }); }, []);

      const loadRuns = useCallback(async function () {
        try {
          const data = await jget("/runs");
          patch({ runs: data.runs || [], error: null });
        } catch (e) { patch({ error: String(e && e.message || e) }); }
      }, [patch]);

      const loadRun = useCallback(async function (runId) {
        patch({ runId: runId, nodeId: null, output: null, hasReport: false, phase: "run" });
        try {
          const data = await jget("/run?runId=" + encodeURIComponent(runId));
          patch({ nodes: data.nodes || [], manifest: data.manifest || null, hasReport: !!data.hasReport, error: null });
        } catch (e) { patch({ error: String(e && e.message || e) }); }
      }, [patch]);

      const loadNode = useCallback(async function (nodeId) {
        if (!state.runId) return;
        patch({ nodeId: nodeId });
        try {
          const data = await jget("/node?runId=" + encodeURIComponent(state.runId) + "&nodeId=" + encodeURIComponent(nodeId));
          patch({ output: data.envelope || null, error: null });
        } catch (e) { patch({ error: String(e && e.message || e) }); }
      }, [state.runId, patch]);

      useEffect(function () {
        loadRuns();
        const timer = setInterval(function () {
          loadRuns();
          if (state.runId && state.manifest && state.manifest.status === "running") loadRun(state.runId);
        }, 5000);
        return function () { clearInterval(timer); };
      }, [loadRuns, loadRun, state.runId, state.manifest && state.manifest.status]);

      const children = [];
      children.push(h("style", { key: "s" }, styleText));
      children.push(h("div", { key: "bar", className: css.bar }, [
        h("button", { key: "back", className: css.btn, disabled: state.phase === "runs", onClick: function () { patch({ phase: "runs", runId: null, nodeId: null, output: null, hasReport: false }); } }, "← 运行列表"),
        h("button", { key: "refresh", className: css.btn, onClick: function () { if (state.phase === "run" && state.runId) loadRun(state.runId); else loadRuns(); } }, "刷新"),
        (state.phase === "run" && state.hasReport) ? h("button", { key: "report", className: css.btn, onClick: function () { loadNode("REPORT"); } }, "📄 查看 REPORT.md") : null,
        state.runId ? h("span", { key: "rid", className: css.muted }, state.runId) : null
      ]));
      if (state.error) children.push(h("div", { key: "err", className: css.err }, state.error));
      if (state.manifest && state.manifest.durationMs != null) {
        children.push(h("div", { key: "meta", className: css.muted },
          "状态 " + (state.manifest.status || "?") + " · 墙钟 " + fmtDur(state.manifest.durationMs) +
          (state.manifest.counts ? " · 成功 " + (state.manifest.counts.ok || 0) + " / 失败 " + (state.manifest.counts.failed || 0) : "")));
      }
      children.push(state.phase === "runs"
        ? h(RunList, { key: "runs", runs: state.runs, selected: state.runId, onSelect: loadRun })
        : h(NodeList, { key: "nodes", nodes: state.nodes, selected: state.nodeId, onSelect: loadNode }));
      if (state.output) {
        const o = state.output;
        children.push(h("div", { key: "detail", className: css.detail }, [
          h("div", { key: "h", className: css.muted },
            o.nodeId + " · " + o.status + " · " + (o.model || "?") + (o.tokens != null ? " · " + o.tokens + " tokens" : "") + (o.elapsed != null ? " · " + fmtDur(o.elapsed) : "")),
          o.error ? h("div", { key: "e", className: css.err }, String(o.error)) : null,
          h("pre", { key: "p", className: css.pre }, o.output || "(无输出)")
        ]));
      }
      return h("div", { className: css.root }, children);
    }

    const inject = ["sidebarRightTabs", "slots"];
    function apply(ctx) {
      ctx.effect(function () {
        return ctx.sidebarRightTabs.register({
          id: TAB_ID,
          kind: TAB_ID,
          multiple: false,
          priority: "builtin",
          title: function () { return "DAG 流水线"; },
          guide: [{
            id: "about",
            order: 20,
            title: function () { return "多模型并发 DAG"; },
            description: function () { return "查看 dag_run 的运行记录与每个节点的产物（只读，数据来自 ~/.dsh/dag-runs）。"; }
          }]
        });
      }, "dag-fanout:tab");
      ctx.effect(function () {
        return ctx.slots.inject("sidebar.right.pane.tab", function () {
          return ctx.slots.register({ name: "sidebar.right.pane.tab", key: TAB_ID }, DagPanel);
        });
      }, "dag-fanout:body");
    }

    exports.apply = apply;
    exports.inject = inject;
    return module.exports;
  }
});
