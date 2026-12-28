// herdr 0.9.5 socket API on tsm's socket (protocol 22), so the `herdr` CLI,
// the herdr skill and scripts written for herdr work inside tsm panes
// (HERDR_SOCKET_PATH points at tsm). Shapes follow herdr's bundled schema
// (`herdr api schema`): results carry `type`, errors carry `code`.
//
// Ids are tsm's: panes p12, spaces w3, tabs w3:t1. herdr passes ids through
// unchanged, so `herdr pane read p12` works. Methods with no tsm counterpart
// (plugins, popups, copy mode, client window/shell surfaces) answer
// unsupported_method.
//
// ctx: { api(method, params, client), panes, workspaces, tabs, order, wsOrder, tabOrder,
//        paneOf(id), screenText(p, opts), client, focusOf(client) }

export const HERDR_PROTOCOL = 22;
export const HERDR_VERSION = "0.9.5";

export class HerdrError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
const fail = (code, msg) => { throw new HerdrError(code, msg); };

const AGENT_STATUS = (s) => (["idle", "working", "blocked", "done"].includes(s) ? s : "unknown");

export function makeHerdrApi(ctx) {
  const { api } = ctx;
  const direction = (d) => ["left", "right", "up", "down"].includes(d) ? d : fail("invalid_params", `direction must be left, right, up or down (got ${d})`);
  const wtInfo = (w, linked) => ({
    path: w.path, branch: w.branch || null, label: w.branch || w.path.split(/[\\/]/).pop(),
    is_bare: !!w.bare, is_detached: !w.branch && !w.bare, is_linked_worktree: !!linked, is_prunable: false,
    open_workspace_id: w.workspace || null,
  });
  const finishSwap = async (r, p) => { r.swap.layout = await api("tsm.layout", { pane: p.id }); return r; };
  const pane = (id) => ctx.paneOf(id) || fail("pane_not_found", `pane ${id} not found`);
  const ws = (id) => ctx.workspaces.get(id) || fail("workspace_not_found", `workspace ${id} not found`);
  const tab = (id) => ctx.tabs.get(id) || fail("tab_not_found", `tab ${id} not found`);
  const focused = (client) => ctx.focusOf(client);

  const paneInfo = (p, client) => {
    const meta = ctx.metaOf(p) || {};
    return {
      pane_id: p.id, terminal_id: `term_${p.id}`, workspace_id: p.ws, tab_id: p.tab,
      focused: focused(client) === p.id,
      cwd: p.cwd || null, foreground_cwd: p.cwd || null,
      label: p.name || null, title: meta.title || p.title || null,
      terminal_title: p.title || null, terminal_title_stripped: p.title || null,
      agent: p.agent || null, display_agent: meta.display_agent || null,
      agent_status: AGENT_STATUS(p.state),
      agent_session: p.sessionPath ? { kind: "path", value: p.sessionPath } : null,
      state_labels: meta.state_labels || {}, tokens: meta.tokens || {},
      revision: p.changed || 0, restore_error: null,
    };
  };
  const agentInfo = (p, client) => ({
    ...paneInfo(p, client), name: p.name || null,
    interactive_ready: p.state !== "working" && p.state !== "starting", launch_pending: p.state === "starting",
    state_change_seq: p.changed || 0, completion_seq: null, screen_detection_skipped: !!p.reported,
  });
  const paneIds = (wsId, tabId) => ctx.order().filter((id) => { const q = ctx.panes.get(id); return q && (!wsId || q.ws === wsId) && (!tabId || q.tab === tabId); });
  const rollup = (ids) => {
    const R = { blocked: 4, working: 3, done: 2, idle: 1 };
    let best = "unknown";
    for (const id of ids) { const s = ctx.panes.get(id)?.state; if ((R[s] || 0) > (R[best] || 0)) best = s; }
    return best;
  };
  const tabsOf = (wsId) => ctx.tabOrder().filter((t) => ctx.tabs.get(t)?.ws === wsId);
  const tabInfo = (t, client) => {
    const ids = paneIds(null, t.id);
    const fp = ctx.panes.get(focused(client));
    return { tab_id: t.id, workspace_id: t.ws, label: t.name || `tab ${tabsOf(t.ws).indexOf(t.id) + 1}`, number: tabsOf(t.ws).indexOf(t.id) + 1, focused: fp?.tab === t.id, pane_count: ids.length, agent_status: AGENT_STATUS(rollup(ids)) };
  };
  const wsInfo = (w, client) => {
    const ids = paneIds(w.id);
    const fp = ctx.panes.get(focused(client));
    const ts = tabsOf(w.id);
    return {
      workspace_id: w.id, label: w.name, number: ctx.wsOrder().indexOf(w.id) + 1,
      focused: fp?.ws === w.id, active_tab_id: fp?.ws === w.id ? fp.tab : ts[0] || `${w.id}:t1`,
      pane_count: ids.length, tab_count: ts.length, agent_status: AGENT_STATUS(rollup(ids)),
      tokens: {}, worktree: w.worktree ? { path: w.worktree.path, branch: w.worktree.branch || null } : null,
      cwd: w.cwd,
    };
  };
  // herdr agent targets: a unique live agent name, or a pane id.
  const agentTarget = (t) => {
    const byId = ctx.paneOf(t);
    if (byId) return byId;
    const named = [...ctx.panes.values()].filter((p) => p.name === t && p.agent);
    if (named.length === 1) return named[0];
    if (named.length > 1) fail("agent_name_ambiguous", `agent name ${t} matches ${named.length} panes`);
    fail("agent_not_found", `agent ${t} not found`);
  };
  const readText = async (p, prm) => {
    const src = prm.source || "recent";
    const lines = prm.lines ?? null;
    if (prm.format === "ansi" || prm.strip_ansi === false) return (await api("tsm.capture", { pane: p.id, ansi: true, all: src !== "visible" })).text;
    return (await api("tsm.capture", { pane: p.id, all: src !== "visible" && !lines, lines: lines || undefined })).text;
  };
  const read = async (p, prm) => {
    let text = await readText(p, prm);
    if (prm.lines) text = text.split("\n").slice(-prm.lines).join("\n");
    return { pane_id: p.id, workspace_id: p.ws, tab_id: p.tab, source: prm.source || "recent", format: prm.format || "text", text, revision: p.changed || 0, truncated: false };
  };
  const dir = (d) => (d === "down" || d === "vertical" || d === "v" ? "v" : "h");

  return async function herdrMethod(method, prm = {}, client) {
    prm = prm || {};
    switch (method) {
      case "ping":
        return { type: "pong", version: HERDR_VERSION, protocol: HERDR_PROTOCOL, capabilities: { live_handoff: true, detached_server_daemon: true, endpoint_protocol_generation: 1, surface_interest: false, health_check: true, ssh_agent_registration: false }, server: "tsm" };

      // ---- workspaces
      case "workspace.list": return { type: "workspace_list", workspaces: ctx.wsOrder().map((id) => wsInfo(ctx.workspaces.get(id), client)) };
      case "workspace.get": return { type: "workspace_info", workspace: wsInfo(ws(prm.workspace_id), client) };
      case "workspace.create": {
        // herdr's root pane is a shell; agents are started into it (agent.start).
        const r = await api("tsm.ws.new", { name: prm.label || undefined, cwd: prm.cwd, profile: "shell", focus: prm.focus === true }, client);
        const w = ws(r.workspace.id), p = r.pane && ctx.panes.get(r.pane.id);
        return { type: "workspace_created", workspace: wsInfo(w, client), tab: p ? tabInfo(tab(p.tab), client) : null, root_pane: p ? paneInfo(p, client) : null };
      }
      case "workspace.focus": {
        const w = ws(prm.workspace_id);
        const id = paneIds(w.id)[0];
        if (id && client) await api("tsm.focus", { pane: id }, client);
        return { type: "workspace_info", workspace: wsInfo(w, client) };
      }
      case "workspace.rename": ws(prm.workspace_id); await api("tsm.ws.rename", { ws: prm.workspace_id, name: prm.label }); return { type: "workspace_info", workspace: wsInfo(ws(prm.workspace_id), client) };
      case "workspace.report_metadata": {
        // herdr: display-only tokens on a workspace from one source, optional TTL.
        ws(prm.workspace_id);
        await api("tsm.ws.reportMetadata", { ws: prm.workspace_id, source: String(prm.source || ""), tokens: prm.tokens || {}, ttl_ms: prm.ttl_ms ?? null, seq: prm.seq ?? null });
        return { type: "ok" };
      }
      case "workspace.close": ws(prm.workspace_id); await api("tsm.ws.close", { ws: prm.workspace_id, from: prm.caller_pane_id }); return { type: "ok" };
      case "workspace.move": await api("tsm.ws.move", { ws: prm.workspace_id, to: prm.index ?? prm.position, before: prm.before_workspace_id }); return { type: "ok" };

      // ---- tabs
      case "tab.list": return { type: "tab_list", tabs: ctx.tabOrder().filter((t) => !prm.workspace_id || ctx.tabs.get(t)?.ws === prm.workspace_id).map((t) => tabInfo(ctx.tabs.get(t), client)) };
      case "tab.get": return { type: "tab_info", tab: tabInfo(tab(prm.tab_id), client) };
      case "tab.create": {
        const r = await api("tsm.tab.new", { ws: prm.workspace_id || ctx.panes.get(focused(client))?.ws, name: prm.label, cwd: prm.cwd, profile: "shell", focus: prm.focus === true }, client);
        const p = r.pane && ctx.panes.get(r.pane.id);
        return { type: "tab_created", tab: tabInfo(tab(r.tab.id), client), root_pane: p ? paneInfo(p, client) : null };
      }
      case "tab.focus": tab(prm.tab_id); await api("tsm.tab.focus", { tab: prm.tab_id }, client); return { type: "tab_info", tab: tabInfo(tab(prm.tab_id), client) };
      case "tab.rename": tab(prm.tab_id); await api("tsm.tab.rename", { tab: prm.tab_id, name: prm.label }); return { type: "tab_info", tab: tabInfo(tab(prm.tab_id), client) };
      case "tab.close": tab(prm.tab_id); await api("tsm.tab.close", { tab: prm.tab_id, from: prm.caller_pane_id }); return { type: "ok" };

      // ---- panes
      case "pane.list": return { type: "pane_list", panes: paneIds(prm.workspace_id).map((id) => paneInfo(ctx.panes.get(id), client)) };
      case "pane.get": return { type: "pane_info", pane: paneInfo(pane(prm.pane_id), client) };
      case "pane.current": {
        const id = prm.caller_pane_id || focused(client);
        return { type: "pane_current", pane: paneInfo(pane(id), client) };
      }
      case "pane.read": return { type: "pane_read", read: await read(pane(prm.pane_id), prm) };
      case "pane.send_text": pane(prm.pane_id); await api("tsm.send", { pane: prm.pane_id, text: String(prm.text ?? ""), enter: false }); return { type: "ok" };
      case "pane.send_keys": pane(prm.pane_id); await api("tsm.keys", { pane: prm.pane_id, keys: prm.keys || [] }); return { type: "ok" };
      case "pane.send_input": {
        pane(prm.pane_id);
        if (prm.text) await api("tsm.send", { pane: prm.pane_id, text: String(prm.text), enter: false });
        if (prm.keys?.length) await api("tsm.keys", { pane: prm.pane_id, keys: prm.keys });
        return { type: "ok" };
      }
      case "pane.split": {
        const src = prm.target_pane_id || focused(client);
        pane(src);
        // herdr splits open a shell; tsm's default would start an agent.
        const r = await api("tsm.split", { pane: src, dir: dir(prm.direction), cwd: prm.cwd, profile: "shell", ratio: prm.ratio, focus: prm.focus === true }, client);
        return { type: "pane_info", pane: paneInfo(ctx.panes.get(r.pane.id), client) };
      }
      case "pane.close": pane(prm.pane_id); await api("tsm.kill", { pane: prm.pane_id }); return { type: "ok" };
      case "pane.rename": pane(prm.pane_id); await api("tsm.rename", { pane: prm.pane_id, name: prm.label || "" }); return { type: "pane_info", pane: paneInfo(pane(prm.pane_id), client) };
      case "pane.focus": pane(prm.pane_id); if (client) await api("tsm.focus", { pane: prm.pane_id }, client); return { type: "pane_info", pane: paneInfo(pane(prm.pane_id), client) };
      case "pane.clear": pane(prm.pane_id); await api("tsm.keys", { pane: prm.pane_id, keys: ["ctrl+l"] }); return { type: "ok" };
      case "pane.wait_for_output": {
        const p = pane(prm.pane_id);
        const m = prm.match || {};
        const pattern = m.type === "regex" ? String(m.value) : String(m.value ?? "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const r = await api("tsm.waitOutput", { pane: p.id, pattern, timeout: prm.timeout_ms ?? 0, all: prm.source !== "visible" });
        if (!r.matched) fail(r.timeout ? "timeout" : "pane_not_found", r.timeout ? `timed out waiting for output in ${p.id}` : `pane ${p.id} went away`);
        const text = await readText(p, prm);
        const line = text.split("\n").find((l) => new RegExp(pattern).test(l)) || r.match;
        return { type: "output_matched", pane_id: p.id, matched_line: line, read: await read(p, prm), revision: p.changed || 0 };
      }
      case "pane.process_info": {
        // herdr PaneProcessInfo: the shell (pane's own process), its tty, the
        // foreground process group and its processes.
        const p = pane(prm.pane_id || focused(client));
        return { type: "pane_process_info", process_info: await api("tsm.processInfo", { pane: p.id }) };
      }
      case "pane.edges": {
        // Which sides of the pane touch another pane (herdr PaneEdgesResult).
        const p = pane(prm.pane_id || focused(client));
        const r = await api("tsm.edges", { pane: p.id });
        return { type: "pane_edges", edges: { pane_id: p.id, left: r.left, right: r.right, up: r.up, down: r.down, layout: await api("tsm.layout", { pane: p.id }) } };
      }
      // ---- worktrees (herdr worktree list/create/open/remove over tsm's worktree spaces)
      case "worktree.list": {
        const r = await api("tsm.worktree.list", { cwd: prm.cwd || undefined, ws: prm.workspace_id || undefined }, client);
        const name = r.repo.split(/[\\/]/).pop().replace(/\.git$/, "");
        const src = [...ctx.workspaces.values()].find((w) => !w.worktree && w.cwd && r.worktrees[0] && w.cwd === r.worktrees[0].path);
        return {
          type: "worktree_list",
          source: { repo_key: r.repo, repo_name: name, repo_root: r.repo, source_checkout_path: prm.cwd || r.repo, source_workspace_id: prm.workspace_id || src?.id || null },
          worktrees: r.worktrees.map((w, i) => wtInfo(w, i > 0)),
        };
      }
      case "worktree.create": case "worktree.open": {
        const open = method === "worktree.open";
        const r = await api(open ? "tsm.worktree.open" : "tsm.worktree.create", { cwd: prm.cwd || undefined, ws: prm.workspace_id || undefined, branch: prm.branch || undefined, base: prm.base || undefined, path: prm.path || undefined, label: prm.label || undefined, focus: !!prm.focus }, client);
        const w = ctx.workspaces.get(r.workspace.id);
        const info = wtInfo({ path: r.path, branch: w?.worktree?.branch || prm.branch || "", bare: false, workspace: r.workspace.id }, true);
        return open
          ? { type: "worktree_opened", workspace: wsInfo(w, client), worktree: info, already_open: !!r.existed }
          : { type: "worktree_created", workspace: wsInfo(w, client), worktree: info };
      }
      case "worktree.remove": {
        const w = ws(prm.workspace_id);
        if (!w.worktree) fail("invalid_params", `${prm.workspace_id} is not a worktree workspace`);
        const r = await api("tsm.worktree.remove", { ws: w.id, force: !!prm.force }, client);
        return { type: "worktree_removed", workspace_id: prm.workspace_id, workspace: null, forced: !!prm.force, worktree: wtInfo({ path: r.path, branch: r.branch, bare: false, workspace: null }, true) };
      }

      case "pane.neighbor": {
        const p = pane(prm.pane_id || focused(client));
        const dir = direction(prm.direction);
        const r = await api("tsm.neighbor", { pane: p.id, direction: dir });
        return { type: "pane_neighbor", neighbor: { pane_id: p.id, direction: dir, neighbor_pane_id: r.neighbor, layout: await api("tsm.layout", { pane: p.id }) } };
      }
      case "pane.resize": {
        const p = pane(prm.pane_id || focused(client));
        const r = await api("tsm.resizeDir", { pane: p.id, direction: direction(prm.direction), amount: prm.amount });
        return { type: "pane_resize", resize: { changed: r.changed, pane_id: p.id, focused_pane_id: focused(client) || p.id, reason: r.changed ? null : "unchanged", layout: await api("tsm.layout", { pane: p.id }) } };
      }
      case "pane.swap": {
        // Either source + target, or a pane (default: focused) and a direction.
        const src = pane(prm.source_pane_id || prm.pane_id || focused(client));
        let target = prm.target_pane_id || null;
        if (!target && prm.direction) target = (await api("tsm.neighbor", { pane: src.id, direction: direction(prm.direction) })).neighbor;
        const res = (changed, reason) => ({ type: "pane_swap", swap: { changed, reason, source_pane_id: src.id, target_pane_id: target, focused_pane_id: focused(client) || src.id, layout: null } });
        if (!target) return finishSwap(res(false, prm.direction ? "no_neighbor" : "not_found"), src);
        if (target === src.id) return finishSwap(res(false, "same_pane"), src);
        const q = ctx.paneOf(target);
        if (!q) return finishSwap(res(false, "not_found"), src);
        if (q.tab !== src.tab) return finishSwap(res(false, "cross_tab"), src);
        await api("tsm.swapPanes", { pane: src.id, with: q.id });
        return finishSwap(res(true, null), src);
      }
      case "pane.focus_direction": {
        const p = pane(prm.pane_id || focused(client));
        const dir = direction(prm.direction);
        const n = (await api("tsm.neighbor", { pane: p.id, direction: dir })).neighbor;
        if (n) await api("tsm.focus", { pane: n });
        return { type: "pane_focus_direction", focus: { changed: !!n, source_pane_id: p.id, focused_pane_id: n || focused(client) || null, reason: n ? null : "no_neighbor", layout: await api("tsm.layout", { pane: p.id }) } };
      }
      case "pane.layout": {
        const p = pane(prm.pane_id || focused(client));
        return { type: "pane_layout", layout: (await api("tsm.layout", { pane: p.id })) };
      }
      case "pane.zoom": return { type: "pane_zoom", zoom: { pane_id: prm.pane_id || focused(client), zoomed: false, supported: false } };

      // ---- agents
      case "agent.list": return { type: "agent_list", agents: ctx.order().map((id) => ctx.panes.get(id)).filter((p) => p?.agent).map((p) => agentInfo(p, client)) };
      case "agent.get": return { type: "agent_info", agent: agentInfo(agentTarget(prm.target), client) };
      case "agent.read": { const p = agentTarget(prm.target); return { type: "pane_read", read: await read(p, prm) }; }
      case "agent.rename": { const p = agentTarget(prm.target); await api("tsm.rename", { pane: p.id, name: prm.name || "" }); return { type: "agent_info", agent: agentInfo(p, client) }; }
      case "agent.focus": { const p = agentTarget(prm.target); if (client) await api("tsm.focus", { pane: p.id }, client); return { type: "agent_info", agent: agentInfo(p, client) }; }
      case "agent.send_keys": { const p = agentTarget(prm.target); await api("tsm.keys", { pane: p.id, keys: prm.keys || [] }); return { type: "ok" }; }
      case "agent.prompt": {
        const p = agentTarget(prm.target);
        if (p.state === "blocked") fail("agent_blocked", `agent ${prm.target} is blocked`);
        await api("tsm.send", { pane: p.id, text: String(prm.text ?? ""), enter: true });
        if (prm.wait) {
          // Wait for this turn: working first, then ready again.
          const t0 = Date.now();
          while (ctx.panes.has(p.id) && p.state !== "working" && Date.now() - t0 < 10000) await new Promise((r) => setTimeout(r, 150));
          await api("tsm.wait", { pane: p.id, states: ["idle", "done", "blocked", "exited"] });
        }
        return { type: "agent_prompted", agent: agentInfo(p, client) };
      }
      case "agent.wait": {
        const p = agentTarget(prm.target);
        const until = prm.until ? (Array.isArray(prm.until) ? prm.until : [prm.until]) : ["idle", "done", "blocked"];
        const states = until.flatMap((u) => (u === "ready" ? ["idle", "done"] : [u]));
        const r = await api("tsm.wait", { pane: p.id, states: [...states, "exited"], timeout: prm.timeout_ms ?? 0 });
        if (r.timeout) fail("timeout", `timed out waiting for ${prm.target}`);
        return { type: "agent_info", agent: agentInfo(p, client) };
      }
      case "agent.start": {
        const p = pane(prm.pane_id);
        const argv = [prm.kind === "tim" ? "tim-agent" : prm.kind, ...(prm.args || [])].map((s) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : `'${String(s).replace(/'/g, "'\\''")}'`));
        await api("tsm.send", { pane: p.id, text: argv.join(" "), enter: true });
        if (prm.name) await api("tsm.rename", { pane: p.id, name: prm.name });
        const t0 = Date.now(), limit = prm.timeout_ms ?? 30000;
        while (ctx.panes.has(p.id) && !p.agent && Date.now() - t0 < limit) await new Promise((r) => setTimeout(r, 200));
        if (!p.agent) fail("agent_not_ready", `${prm.kind} did not report in ${p.id}`);
        return { type: "agent_started", agent: agentInfo(p, client), argv };
      }
      case "agent.explain": { const p = agentTarget(prm.target); return { type: "agent_explain", explain: await api("tsm.explain", { pane: p.id }) }; }

      // ---- session / server
      case "session.snapshot": return { type: "session_snapshot", snapshot: { workspaces: ctx.wsOrder().map((id) => wsInfo(ctx.workspaces.get(id), client)), tabs: ctx.tabOrder().map((t) => tabInfo(ctx.tabs.get(t), client)), panes: ctx.order().map((id) => paneInfo(ctx.panes.get(id), client)) } };
      case "layout.export": { const p = pane(prm.pane_id || focused(client) || ctx.order()[0]); return { type: "layout_export", layout: await api("tsm.layout.export", { ws: prm.workspace_id || p.ws }) }; }
      case "server.reload_config": await api("tsm.reload", {}); return { type: "config_reload", status: "applied", diagnostics: [] };
      case "server.stop": fail("unsupported_method", "use `tsm stop` (stopping from a pane is refused; see tsm stop --help)");
      default: return undefined; // not handled here
    }
  };
}
