(() => {
  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
  const views = ["sessions", "history", "knowledge", "settings", "project", "projects", "signin", "workflow", "agents", "launcher"];
  const titles = {
    sessions: "Sessions", history: "History", knowledge: "Knowledge", settings: "Settings",
    project: "Project setup", projects: "Project selection", signin: "Sign in", workflow: "Workflows", agents: "Custom agents and hooks", launcher: "Workspace launcher"
  };
  const toast = $("#toast");
  let toastTimer;
  let lastChatFocus = null;
  let chatReplyTimer = null;
  let selectedHandoffText = "Consider checking the retry boundary before the next review checkpoint.";
  let currentView = "sessions";

  function announce(message) {
    toast.textContent = message;
    toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toast.hidden = true; }, 3600);
  }

  function navigate(view, { history = true, focus = true } = {}) {
    if (!views.includes(view)) return;
    currentView = view;
    for (const candidate of views) {
      const section = $(`#view-${candidate}`);
      if (!section) continue;
      const active = candidate === view;
      section.hidden = !active;
      section.classList.toggle("active", active);
    }
    $("#page-crumb").textContent = titles[view];
    $$(".main-nav [data-view]").forEach((button) => {
      const selected = button.dataset.view === view || (view === "workflow" && button.dataset.view === "sessions") || (view === "agents" && button.dataset.view === "settings");
      if (selected) button.setAttribute("aria-current", "page"); else button.removeAttribute("aria-current");
    });
    if (history) window.history.pushState({ view }, "", `#${view}`);
    if (focus) {
      const heading = $(`#view-${view} h1`);
      if (heading) {
        heading.setAttribute("tabindex", "-1");
        heading.focus({ preventScroll: true });
      }
      window.scrollTo({ top: 0, behavior: "instant" });
    }
  }

  window.addEventListener("popstate", () => navigate(location.hash.slice(1) || "sessions", { history: false, focus: true }));
  if (location.hash && views.includes(location.hash.slice(1))) navigate(location.hash.slice(1), { history: false, focus: false });

  document.addEventListener("click", (event) => {
    const routeButton = event.target.closest("[data-view]");
    if (routeButton) {
      event.preventDefault();
      navigate(routeButton.dataset.view);
      return;
    }

    const noticeButton = event.target.closest("[data-notice]");
    if (noticeButton) {
      announce(noticeButton.dataset.notice);
      return;
    }
    if (event.target.closest("[data-replay]")) {
      const action = event.target.closest("[data-replay]");
      const status = $(".replay-card .status-label");
      status.className = "status-label running";
      status.innerHTML = "<i></i>Running sample replay";
      action.disabled = true;
      setTimeout(() => {
        status.className = "status-label error";
        status.innerHTML = "<i></i>Interrupted · step 4";
        action.disabled = false;
        announce("Replay stopped at step 4 in QA Sample. No evidence was saved.");
      }, 850);
      return;
    }
    if (event.target.closest("[data-discovery]")) {
      const action = event.target.closest("[data-discovery]");
      action.disabled = true;
      const status = $(".discovery-loading p");
      if (status) status.textContent = "Checking the authorized sample origin…";
      announce("Screen discovery started for the authorized sample origin.");
      setTimeout(() => {
        action.disabled = false;
        if (status) status.textContent = "Sample origin unavailable. No inventory was saved.";
        announce("Discovery could not connect. Existing inventory is unchanged.");
      }, 850);
      return;
    }

    if (event.target.closest("[data-open-session]")) {
      const panel = $("#new-session-panel");
      panel.hidden = false;
      $(`[data-open-session]`).setAttribute("aria-expanded", "true");
      $("input", panel).focus();
      return;
    }
    if (event.target.closest("[data-close-session]")) {
      $("#new-session-panel").hidden = true;
      $(`[data-open-session]`).setAttribute("aria-expanded", "false");
      $(`[data-open-session]`).focus();
      return;
    }
    if (event.target.closest("[data-create-session]")) {
      const panel = $("#new-session-panel");
      const [titleInput, descriptionInput] = $$('input, textarea', panel);
      const [roleSelect, providerSelect, groupSelect, environmentSelect] = $$('select', panel);
      const title = titleInput.value.trim();
      if (!title) { titleInput.setCustomValidity("Enter a session title."); titleInput.reportValidity(); return; }
      titleInput.setCustomValidity("");
      if (providerSelect.value === "Copilot") {
        announce("Copilot sign-in is required before this sample session can start.");
        providerSelect.focus();
        return;
      }
      const role = roleSelect.value;
      const roleClass = role === "Dev" ? "dev" : role === "Test QA" ? "test" : "security";
      const group = groupSelect.value;
      const environment = environmentSelect.value;
      const row = document.createElement("button");
      row.type = "button";
      row.className = "session-row";
      row.dataset.sessionName = title;
      row.dataset.role = role;
      row.dataset.provider = providerSelect.value;
      row.dataset.environment = environment;
      row.setAttribute("role", "listitem");
      row.innerHTML = `<span class="row-title"><strong></strong><small></small></span><span class="role-label"></span><span class="provider-label"></span><span class="status-label needs"><i></i>Needs setup</span>`;
      $(".row-title strong", row).textContent = title;
      $(".row-title small", row).textContent = `${group} · ${environment}`;
      $(".role-label", row).textContent = role;
      $(".role-label", row).classList.add(roleClass);
      $(".provider-label", row).textContent = providerSelect.value;
      $(".session-rows").prepend(row);
      panel.hidden = true;
      $(`[data-open-session]`).setAttribute("aria-expanded", "false");
      row.click();
      announce(`Sample ${role} session created for ${environment}. ${descriptionInput.value.trim() ? "Description retained." : "No description added."}`);
      return;
    }
    if (event.target.closest("[data-signin]")) {
      const button = event.target.closest("[data-signin]");
      const input = $("#view-signin input[type=password]");
      if (!input.value) {
        $(".sign-in-error").textContent = "Enter the one-time operator code to continue.";
        $(".sign-in-error").hidden = false;
        input.focus();
        return;
      }
      input.setCustomValidity("");
      button.disabled = true;
      $(".loading-signin").hidden = false;
      $(".sign-in-error").hidden = true;
      setTimeout(() => {
        button.disabled = false;
        $(".loading-signin").hidden = true;
        $(".sign-in-error").hidden = false;
        input.value = "";
        input.focus();
      }, 600);
      return;
    }
    if (event.target.closest("[data-add-group]")) {
      const name = window.prompt("Name this sample session group");
      if (name?.trim()) {
        const group = document.createElement("button");
        group.type = "button";
        group.className = "tree-child";
        group.innerHTML = `<span class="tree-branch" aria-hidden="true"></span><span></span><span class="count">0</span>`;
        $("span:nth-child(2)", group).textContent = name.trim();
        $(".group-tree").append(group);
        announce(`Group “${name.trim()}” created in the sample project.`);
      }
      return;
    }
    if (event.target.closest("[data-toggle-session]") ) {
      const button = event.target.closest("[data-toggle-session]");
      const paused = button.textContent.includes("Pause");
      button.textContent = paused ? "Resume session" : "Pause session";
      const status = $(".active-session-head").closest(".active-session-panel").querySelector(".route-head .status-label");
      status.className = `status-label ${paused ? "waiting" : "running"}`;
      status.innerHTML = `<i></i>${paused ? "Paused" : "Running"}`;
      announce(paused ? "Session paused. Resume continues with the same project and revision context." : "Session resumed from its saved checkpoint.");
      return;
    }
    if (event.target.closest("[data-cancel-session]")) {
      if (window.confirm("Cancel this sample session? Its current work will be marked interrupted and resumable.")) {
        const status = $(".active-session-panel .route-head .status-label");
        status.className = "status-label error";
        status.innerHTML = "<i></i>Interrupted";
        announce("Session interrupted and available to resume. No other role session was affected.");
      }
      return;
    }

    const session = event.target.closest("[data-session-name]");
    if (session) {
      const selectedRow = session.closest(".session-row") || $(`.session-row[data-session-name="${CSS.escape(session.dataset.sessionName)}"]`);
      $$(".session-row").forEach((row) => {
        const selected = row === selectedRow;
        row.classList.toggle("selected", selected);
        if (selected) row.setAttribute("aria-current", "true"); else row.removeAttribute("aria-current");
      });
      $("#active-session-heading").textContent = session.dataset.sessionName;
      $(".active-session-head .eyebrow").textContent = "Selected session · Sample";
      if (selectedRow) {
        const role = selectedRow.dataset.role || $(".role-label", selectedRow)?.textContent.trim() || "Unassigned";
        const provider = selectedRow.dataset.provider || $(".provider-label", selectedRow)?.textContent.trim() || "Not selected";
        const environment = selectedRow.dataset.environment || "Not selected";
        const roleClass = role === "Dev" ? "dev" : role === "Test QA" ? "test" : role === "Security QA" ? "security" : "unassigned";
        const identity = $$(".session-ident span");
        identity[0].className = `role-label ${roleClass}`;
        identity[0].textContent = role;
        identity[1].textContent = provider;
        identity[3].textContent = environment;
        const status = $(".status-label", selectedRow);
        const routeStatus = $(".active-session-panel .route-head .status-label");
        const statusType = ["running", "waiting", "ready", "needs", "error"].find((name) => status?.classList.contains(name)) || "needs";
        const statusText = status?.textContent.trim() || "Needs setup";
        routeStatus.className = `status-label ${statusType}`;
        routeStatus.innerHTML = `<i></i>${statusText}`;
        $(".route-head strong").textContent = ({ running: "Implementation", waiting: "Plan review", ready: "Ready to begin", needs: "Project setup", error: "Interrupted" })[statusType];
        const environmentRow = $$(".context-panel dl div").find((item) => $("dt", item)?.textContent === "Environment");
        if (environmentRow) $("dd", environmentRow).textContent = environment;
        const repositoryRow = $$(".context-panel dl div").find((item) => $("dt", item)?.textContent === "Repository");
        const worktreeRow = $$(".context-panel dl div").find((item) => $("dt", item)?.textContent === "Worktree");
        if (repositoryRow) $("dd", repositoryRow).textContent = role === "Test QA" ? "Not configured" : role === "Security QA" ? "storefront-web · read only" : "storefront-web";
        if (worktreeRow) $("dd", worktreeRow).textContent = role === "Dev" ? "checkout-reliability" : role === "Test QA" ? "Not configured" : "Source only";
        $(".chat-status .role-label").textContent = role;
        $(".chat-status .role-label").className = `role-label ${roleClass}`;
        $(".chat-status span:nth-child(2)").textContent = `${provider} · ${provider === "Copilot" ? "sign-in required" : "available"}`;
        $(`[data-handoff-source] b`).textContent = `${provider} side chat`;
        $(`[data-handoff-source] p`).textContent = role === "Security QA" ? "The sample source review flags an unverified dependency change and asks for evidence before the human review gate." : role === "Test QA" ? "The sample flow reaches the retry step in QA Sample. It does not modify the main session." : "The sample change limits repeated checkout attempts and records the outcome for review. It does not modify the main session.";
        $(".chat-context span:nth-of-type(2)").textContent = `${session.dataset.sessionName} · ${environment}`;
      }
      announce(`${session.dataset.sessionName} selected. Role, provider, environment, and project scope stay visible.`);
      return;
    }

    const recordButton = event.target.closest("[data-history-record]");
    if (recordButton) {
      const row = recordButton.closest("tr");
      $$("#view-history tbody tr").forEach((candidate) => candidate.classList.toggle("selected-row", candidate === row));
      const role = $(".role-label", row).textContent;
      const provider = row.cells[2].textContent.trim();
      const result = row.cells[3].textContent.trim();
      $("#view-history .detail-panel h2").textContent = recordButton.textContent.trim();
      $("#view-history .detail-subtitle").textContent = `${role} · Sample Storefront · ${provider}`;
      $("#view-history .notice-box b").textContent = result === "Reviewed" ? "Evidence available" : "Transient results";
      announce(`${recordButton.textContent.trim()} selected. ${role} history details are shown.`);
      return;
    }

    const knowledgeTab = event.target.closest("[data-knowledge]");
    if (knowledgeTab) {
      $$("[data-knowledge]").forEach((tab) => {
        const selected = tab === knowledgeTab;
        tab.classList.toggle("selected", selected);
        if (selected) tab.setAttribute("aria-current", "page"); else tab.removeAttribute("aria-current");
      });
      renderKnowledge(knowledgeTab.dataset.knowledge);
      return;
    }

    const settingTab = event.target.closest("[data-setting]");
    if (settingTab) {
      $$("[data-setting]").forEach((tab) => {
        const selected = tab === settingTab;
        tab.classList.toggle("selected", selected);
        if (selected) tab.setAttribute("aria-current", "page"); else tab.removeAttribute("aria-current");
      });
      renderSetting(settingTab.dataset.setting);
      return;
    }

    const workflowTab = event.target.closest("[data-workflow]");
    if (workflowTab) {
      $$("[data-workflow]").forEach((tab) => {
        const selected = tab === workflowTab;
        tab.classList.toggle("selected", selected);
        tab.setAttribute("aria-selected", String(selected));
        tab.tabIndex = selected ? 0 : -1;
      });
      applyWorkflow(workflowTab.dataset.workflow);
      return;
    }

    if (event.target.closest("[data-open-chat]")) {
      const chat = $("#side-chat");
      lastChatFocus = document.activeElement;
      lastChatFocus.setAttribute("aria-expanded", "true");
      $(".app-shell").inert = true;
      $(".app-shell").setAttribute("aria-hidden", "true");
      $(".skip-link").inert = true;
      $(".skip-link").setAttribute("aria-hidden", "true");
      chat.hidden = false;
      $("#chat-input").focus();
      return;
    }
    if (event.target.closest("[data-close-chat]")) {
      closeChat();
      return;
    }
    if (event.target.closest("[data-open-handoff]")) {
      const source = $(`[data-handoff-source] p`);
      selectedHandoffText = source?.textContent.trim() || selectedHandoffText;
      $(".handoff-quote").textContent = `“${selectedHandoffText}”`;
      $("#handoff-dialog form>p").textContent = `This sends one selected message to the ${$(".session-ident .role-label").textContent} session. It does not change the plan or grant new permissions.`;
      $("#handoff-dialog").showModal();
      return;
    }
    if (event.target.closest("[data-handoff='send']")) {
      announce("Selected side-chat message handed to the primary Dev session. No other side-chat context was sent.");
      return;
    }
    if (event.target.closest("[data-open-consent]")) {
      $("#consent-dialog").showModal();
      return;
    }
    if (event.target.closest("[data-consent='transient']")) {
      announce("This run remains transient. Reports and evidence will not be saved.");
      return;
    }
    if (event.target.closest("[data-consent='allow']")) {
      announce("Permission applies to this run only; no commit, push, or publication is enabled.");
      return;
    }
    if (event.target.closest("[data-resume-run]")) {
      $(".workflow-side .notice-box").innerHTML = "<b>Resume ready</b><p>Continue from the last saved workflow stage. Role and environment remain unchanged.</p>";
      announce("Workflow resumed from the last saved checkpoint in this sample.");
      return;
    }
    if (event.target.closest("[data-cancel-run]")) {
      if (window.confirm("Cancel this sample workflow? The run will stay in History as cancelled.")) {
        $(".workflow-side .notice-box").innerHTML = "<b>Cancelled</b><p>This run is stopped. Other sessions continue independently.</p>";
        announce("Workflow cancelled. Other sessions were not affected.");
      }
      return;
    }
    if (event.target.closest("[data-record-start]")) {
      const button = event.target.closest("[data-record-start]");
      const active = button.dataset.recordStart === "true";
      button.dataset.recordStart = String(!active);
      button.textContent = active ? "Start recording" : "Stop recording";
      const status = $(".recording-state .status-label");
      status.className = `status-label ${active ? "waiting" : "running"}`;
      status.innerHTML = `<i></i>${active ? "Not recording" : "Recording active"}`;
      $(".recording-state p").textContent = active ? "Recording stopped. Review and redact the draft before saving." : "Recording is active. Use Stop recording before reviewing or saving the captured draft.";
      announce(active ? "Recording stopped. Review and redact before saving the draft." : "Recording started in the authorized sample environment.");
      return;
    }
  });

  function closeChat() {
    clearTimeout(chatReplyTimer);
    $("#side-chat").hidden = true;
    $(".app-shell").inert = false;
    $(".app-shell").removeAttribute("aria-hidden");
    $(".skip-link").inert = false;
    $(".skip-link").removeAttribute("aria-hidden");
    lastChatFocus?.setAttribute("aria-expanded", "false");
    if (lastChatFocus?.isConnected) lastChatFocus.focus();
  }

  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !$("#side-chat").hidden) closeChat();
    if (!$("#side-chat").hidden && event.key === "Tab") {
      const focusable = $$("button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), a[href]", $("#side-chat"));
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    }
    if (event.key === "/" && !event.target.matches("input, textarea, select, [contenteditable='true']")) {
      const search = $("#view-sessions input[type=search]");
      if (!$("#view-sessions").hidden) { event.preventDefault(); search.focus(); }
    }
    const activeTab = event.target.closest("[role=tab][data-workflow]");
    if (activeTab && ["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) {
      event.preventDefault();
      const tabs = $$("[role=tab][data-workflow]");
      const index = tabs.indexOf(activeTab);
      const next = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : (index + (event.key === "ArrowRight" ? 1 : tabs.length - 1)) % tabs.length;
      tabs[next].focus();
      tabs[next].click();
    }
  });

  const sessionSearch = $("#view-sessions input[type=search]");
  sessionSearch.addEventListener("input", () => {
    const term = sessionSearch.value.trim().toLowerCase();
    $$(".session-row").forEach((row) => { row.hidden = !row.textContent.toLowerCase().includes(term); });
    if (![...$$('.session-row')].some((row) => !row.hidden)) announce("No sessions match this search. Clear the search or check the current project.");
  });

  const historySearch = $("#view-history input[type=search]");
  const historyRole = $("#view-history .compact-select select");
  const updateHistoryRows = () => {
    const term = historySearch.value.trim().toLowerCase();
    const role = historyRole.value;
    const rows = $$("#view-history tbody tr");
    let visible = 0;
    rows.forEach((row) => {
      const matches = row.textContent.toLowerCase().includes(term) && (role === "All roles" || $(".role-label", row).textContent === role);
      row.hidden = !matches;
      if (matches) visible += 1;
    });
    let empty = $("#history-empty");
    if (!visible && !empty) {
      empty = document.createElement("p");
      empty.id = "history-empty";
      empty.className = "empty-state";
      empty.textContent = "No history records match these filters.";
      $(".history-table-wrap").after(empty);
    } else if (visible && empty) empty.remove();
  };
  historySearch.addEventListener("input", updateHistoryRows);
  historyRole.addEventListener("change", updateHistoryRows);

  const roleField = $$("#new-session-panel select")[0];
  const environmentField = $$("#new-session-panel select")[3];
  roleField.addEventListener("change", () => {
    const security = roleField.value === "Security QA";
    [...environmentField.options].forEach((option) => {
      option.disabled = security && option.value !== "Source only";
      if (security && option.value === "Source only") option.selected = true;
      if (!security && option.value === "Source only" && option.selected) environmentField.selectedIndex = 0;
    });
    announce(security ? "Security QA is source only in this sample. Environment execution is disabled." : `${roleField.value} environment choices are available.`);
  });

  $("#chat-form").addEventListener("submit", (event) => {
    event.preventDefault();
    const input = $("#chat-input");
    const text = input.value.trim();
    if (!text) { input.focus(); announce("Enter a message before sending."); return; }
    const messages = $(".chat-messages");
    const user = document.createElement("div");
    user.className = "chat-message user-message";
    user.innerHTML = `<b>You</b><p></p><small>Sample message</small>`;
    $("p", user).textContent = text;
    messages.append(user);
    input.value = "";
    const pending = document.createElement("div");
    pending.className = "chat-message assistant-message pending-message";
    pending.innerHTML = `<b>Codex side chat</b><p>Checking the selected context…</p><small>Separate response · sample</small>`;
    messages.append(pending);
    messages.scrollTop = messages.scrollHeight;
    chatReplyTimer = setTimeout(() => {
      if (!pending.isConnected) return;
      pending.classList.remove("pending-message");
      pending.classList.add("error-message");
      $("p", pending).textContent = "Sample provider unavailable. The main session continues. Retry this side-chat message when the provider is available.";
      const retry = document.createElement("button");
      retry.type = "button";
      retry.className = "text-button";
      retry.dataset.retryChat = "";
      retry.textContent = "Retry response";
      pending.append(retry);
      messages.scrollTop = messages.scrollHeight;
    }, 750);
  });

  document.addEventListener("click", (event) => {
    if (event.target.closest("[data-retry-chat]")) {
      const message = event.target.closest(".chat-message");
      $("p", message).textContent = "Sample reply received. This thread remains separate from the primary session.";
      event.target.remove();
      message.classList.remove("error-message");
      message.classList.add("assistant-message");
    }
    if (event.target.closest("[data-stop-chat]")) {
      clearTimeout(chatReplyTimer);
      const pending = $(".pending-message");
      if (pending) {
        pending.classList.remove("pending-message");
        $("p", pending).textContent = "Response stopped. The primary session continues.";
      }
      announce("Only the side-chat response was stopped; the primary session continues.");
    }
  });

  const agentEditor = $("#agent-editor");
  const hookEditor = $("#hook-editor");
  const runPreview = $("#agent-run-preview");
  function showEditor(editor, focusSelector) {
    editor.hidden = false;
    editor.querySelector(focusSelector)?.focus();
    editor.scrollIntoView({ behavior: "smooth", block: "start" });
  }
  $$("[data-agent-editor-open]").forEach((button) => button.addEventListener("click", () => showEditor(agentEditor, '[name="agent-name"]')));
  $$("[data-agent-editor-close]").forEach((button) => button.addEventListener("click", () => { agentEditor.hidden = true; announce("Unsaved agent definition closed. Nothing was added to the registry."); }));
  $("[data-hook-editor-open]").addEventListener("click", () => showEditor(hookEditor, 'input'));
  const hookWorkflow = $("[data-hook-workflow]");
  const hookEvent = $("[data-hook-event]");
  const hookEvents = {
    "Development": ["Context intake", "Plan proposed", "Before implementation", "After implementation", "Before handoff", "On failure", "Manual run"],
    "Test QA": ["Context intake", "Plan proposed", "Before test execution", "After QA", "Before handoff", "On failure", "Manual run"],
    "Security QA": ["Context intake", "Plan proposed", "Before authorized testing", "After testing", "Before handoff", "On failure", "Manual run"]
  };
  hookWorkflow.addEventListener("change", () => {
    hookEvent.replaceChildren(new Option("Choose supported event", "", true, true));
    for (const eventName of hookEvents[hookWorkflow.value] || []) hookEvent.add(new Option(eventName, eventName));
    hookEvent.disabled = !hookEvents[hookWorkflow.value];
  });
  $$("[data-hook-editor-close]").forEach((button) => button.addEventListener("click", () => { hookEditor.hidden = true; announce("Unsaved hook draft closed. No workflow behavior changed."); }));
  $("[data-run-preview-open]").addEventListener("click", () => {
    runPreview.hidden = !runPreview.hidden;
    if (!runPreview.hidden) runPreview.scrollIntoView({ behavior: "smooth", block: "start" });
  });
  $("[data-agent-import]").addEventListener("change", (event) => {
    if (event.target.files?.length) announce("Import preview requires validation before a user definition can be added.");
  });

  const resultStates = {
    pass: { state: "Pass · configured gate satisfied", tone: "ready", uncertainty: "Uncertainty · low", title: "Configured checks satisfied", copy: "The user-defined output contract is satisfied for this selected scope. Evidence is linked and the configured gate can advance.", evidence: "Evidence: source-fragment-01 · revision 3 · lines 2–7", next: "The primary workflow may continue under its saved gate policy." },
    finding: { state: "Findings · gate pending", tone: "waiting", uncertainty: "Uncertainty · medium", title: "Sample output", copy: "One finding is linked to the selected input. The primary workflow remains paused until the configured reviewer resolves the gate.", evidence: "Evidence: source-fragment-02 · revision 3 · lines 8–11", next: "Suggested next step: request a second source fragment and review the result." },
    change: { state: "Request information or changes · held", tone: "waiting", uncertainty: "Uncertainty · medium", title: "The parent needs an update", copy: "The configured output contract requests more context or a change before the workflow can continue.", evidence: "Evidence: input-fragment-01 · revision 3 · lines 2–7", next: "A bounded request is handed to the parent for user review." },
    insufficient: { state: "Insufficient evidence · held", tone: "needs", uncertainty: "Uncertainty · high", title: "Evidence is incomplete", copy: "The selected context does not support a complete result. This state stays distinct from pass and needs the configured handling policy.", evidence: "Evidence: 1 of 3 required input fragments · sample", next: "Suggested next step: request the missing context or escalate for review." },
    na: { state: "Not applicable · separate outcome", tone: "needs", uncertainty: "Uncertainty · low", title: "Configured criteria do not apply", copy: "The agent returned not applicable with a reason and supporting context. This outcome is not treated as pass.", evidence: "Evidence: selected scope and condition summary · sample", next: "Suggested next step: record the reason under the configured hook policy." },
    error: { state: "Fail or error · gate remains closed", tone: "error", uncertainty: "Usage · provider unavailable", title: "Child run did not complete", copy: "The provider could not complete this run. No result passed to the parent and the configured failure policy remains active.", evidence: "Run ID: sample-child-04 · definition v1 · isolated context", next: "Retry is available only within the configured retry and budget limits." }
  };
  const agentViewMode = new URLSearchParams(location.search).get("agent");
  if (location.hash === "#agents") {
    if (agentViewMode === "builder") agentEditor.hidden = false;
    if (agentViewMode === "hook") hookEditor.hidden = false;
    if (agentViewMode === "run") runPreview.hidden = false;
  }

  const runPhases = {
    queued: "Queued · waiting for provider",
    running: "Running · streaming structured output",
    interrupted: "Interrupted · recoverable under saved policy",
    cancelled: "Cancelled · no result passed to parent",
    complete: "Complete · configured gate pending review"
  };
  $$("[data-run-phase]").forEach((button) => button.addEventListener("click", () => {
    $$("[data-run-phase]").forEach((item) => { item.classList.toggle("selected", item === button); item.setAttribute("aria-pressed", String(item === button)); });
    announce(`Sample child run: ${runPhases[button.dataset.runPhase]}.`);
  }));

  $$("[data-agent-result]").forEach((button) => button.addEventListener("click", () => {
    const state = resultStates[button.dataset.agentResult];
    if (!state) return;
    $$("[data-agent-result]").forEach((item) => { item.classList.toggle("selected", item === button); item.setAttribute("aria-pressed", String(item === button)); });
    const panel = $("#agent-result");
    $("#agent-result-state", panel).className = `status-label ${state.tone}`;
    $("#agent-result-state", panel).innerHTML = `<i></i>${state.state}`;
    $("#agent-result-uncertainty", panel).textContent = state.uncertainty;
    $("#agent-result-title", panel).textContent = state.title;
    $("#agent-result-copy", panel).textContent = state.copy;
    $("#agent-result-evidence", panel).textContent = state.evidence;
    $("#agent-result-next", panel).textContent = state.next;
    announce(`Sample child run state changed to ${state.state}.`);
  }));

  const workflowContent = {
    Dev: { role: "Dev", roleClass: "dev", title: "Checkout reliability review", subtitle: "Scope, plan approval, implementation, review, and handoff.", plan: "Implement checkout retry boundary", steps: ["Inspect the checkout retry behavior in the selected development worktree.", "Keep the change within the reviewed session scope.", "Return a summary and evidence for human review; do not publish automatically."], destination: "Development destination", destinationNote: "Changes stay in the selected development worktree.", environment: "Development", provider: "Codex", path: ".lekola/dev/checkout-reliability/" },
    "Test QA": { role: "Test QA", roleClass: "test", title: "Payment flow verification", subtitle: "Ticket context, requirements, plan review, authorized execution, and findings.", plan: "Verify checkout error and retry handling", steps: ["Run the saved Checkout happy path flow in QA Sample.", "Verify retry behavior after an intermittent sample response.", "Capture a redacted report; do not commit or publish automatically."], destination: "Test QA destination", destinationNote: "Test QA repository is not configured. Results remain transient unless this run is explicitly approved.", environment: "QA Sample", provider: "Copilot", path: ".lekola/test-qa/QA-142/" },
    "Security QA": { role: "Security QA", roleClass: "security", title: "Dependency exposure check", subtitle: "Source scope, threat review, evidence, and human-reviewed findings.", plan: "Review dependency and data-handling changes", steps: ["Inspect the selected dependency and data-handling source changes.", "Check evidence and authorization; do not access a runtime environment.", "Present redacted findings and citations for human review."], destination: "Security QA destination", destinationNote: "Security QA has source access only. Execution against an environment is disabled.", environment: "Source only", provider: "Claude Code", path: ".lekola/security-qa/SEC-17/" }
  };
  function applyWorkflow(role) {
    const config = workflowContent[role];
    if (!config) return;
    $("#workflow-role-label").textContent = config.role;
    $("#workflow-role-label").className = `role-label ${config.roleClass}`;
    $("#workflow-title").textContent = config.title;
    $("#workflow-subtitle").textContent = config.subtitle;
    $(".plan-review h3").textContent = config.plan;
    $$(".plan-review ul li").forEach((item, index) => { if (config.steps[index]) item.textContent = config.steps[index]; });
    $(".workflow-side>h3").textContent = config.destination;
    $(".workflow-side>p").textContent = config.destinationNote;
    const action = $("[data-open-consent]");
    action.disabled = role === "Dev";
    action.textContent = role === "Dev" ? "Persistence stays in the development worktree" : "Review persistence choice";
    $("#consent-title").textContent = `Save ${config.role} results to the development repository?`;
    $("#consent-dialog form>p").textContent = `The optional ${config.role} repository is missing. Checks can finish with transient results if you decline.`;
    const details = $$("#consent-dialog dd");
    if (details.length >= 4) {
      details[0].textContent = "storefront-web · branch main";
      details[1].textContent = config.path;
      details[2].textContent = role === "Security QA" ? "Redacted findings, source citations, and review notes" : role === "Dev" ? "Change summary and review evidence" : "Report, test script, and redacted screenshots";
      details[3].textContent = "This run only. No commit, push, or publication.";
    }
    const meta = $$(".review-meta span");
    if (meta.length >= 3) {
      meta[0].innerHTML = `Environment <b>${config.environment}</b>`;
      meta[1].innerHTML = `Source <b>main · c48f2a1</b>`;
      meta[2].innerHTML = `Provider <b>${config.provider}</b>`;
    }
  }
  $$("[data-workflow]").forEach((tab, index) => { tab.tabIndex = index ? -1 : 0; });
  const requestedRole = new URLSearchParams(location.search).get("role");
  if (requestedRole && workflowContent[requestedRole]) {
    const selectedTab = $(`[data-workflow="${CSS.escape(requestedRole)}"]`);
    selectedTab.click();
  } else {
    applyWorkflow("Dev");
  }
  $("[data-workflow-enabled]").addEventListener("change", (event) => {
    const enabled = event.target.checked;
    $(".plan-review").classList.toggle("workflow-disabled", !enabled);
    announce(enabled ? "Workflow enabled for the next run." : "Workflow disabled. New execution cannot start until it is enabled.");
  });

  const knowledgeViews = {
    Flows: {
      intro: "Review, edit, validate, and publish browser workflows.",
      action: "New flow",
      body: `<table class="flow-table"><thead><tr><th>Flow</th><th>Group</th><th>Last test</th><th>State</th><th></th></tr></thead><tbody><tr><td><b>Checkout happy path</b><small>Sample Storefront · 8 steps</small></td><td>Purchase journey</td><td>Today, 09:15</td><td><span class="status-label ready"><i></i>Published</span></td><td><button class="text-button" type="button" data-notice="Open flow details and step editor.">Open</button></td></tr><tr><td><b>Payment retry handling</b><small>Sample Storefront · 6 steps</small></td><td>Purchase journey</td><td>Yesterday</td><td><span class="status-label waiting"><i></i>Draft</span></td><td><button class="text-button" type="button" data-notice="Review draft validation and unsaved changes.">Open</button></td></tr></tbody></table><div class="flow-detail"><h3>Draft preview · Payment retry handling</h3><p>Step 4 of 6 · verify the retry banner after a recoverable response.</p><label class="check-label"><input type="checkbox" checked> Assert retry status is visible</label><p class="unsaved-note">Unsaved change · validation is required before publish.</p><div class="content-actions"><button class="button quiet" type="button" data-notice="Draft remains saved locally and unpublished.">Discard draft</button><button class="button primary" type="button" data-notice="Validation passed in sample data. Publish remains a separate action.">Validate draft</button></div></div>`
    },
    Recording: {
      intro: "Capture an authorized browser journey with clear recording controls.", action: "Start recording", actionMode: "record",
      body: `<div class="recording-state"><span class="status-label waiting"><i></i>Not recording</span><b>QA Sample · authorized origin</b><p>Recording is inactive. Browser events, screenshots, and form values will be reviewed before saving.</p></div><h3>Recent recordings</h3><div class="config-row"><span><b>Checkout retry path</b><small>6 steps · last edited today</small></span><button class="text-button" type="button" data-notice="Replay requires a selected authorized environment.">Review</button></div><div class="notice-box warning"><b>Permission and privacy</b><p>Recording is disabled outside an authorized origin. Password and payment fields are masked in the capture preview.</p></div>`
    },
    "Test flow": {
      intro: "Choose a saved flow, environment, and run mode before replay.", action: "Replay selected flow", actionMode: "replay",
      body: `<div class="field-row"><label>Saved flow<select><option>Checkout happy path · 8 steps</option><option>Payment retry handling · 6 steps</option></select></label><label>Environment<select><option>QA Sample · authorized</option><option disabled>Production · not authorized</option></select></label></div><div class="replay-card"><p class="eyebrow">Run preview</p><h3>Checkout happy path</h3><p>8 steps · Sample Storefront · QA Sample · no provider required</p><div class="replay-progress"><span>1. Open checkout</span><span>2. Enter sample address</span><span>3. Confirm order summary</span><span>4–8. Payment and confirmation</span></div><p class="status-label ready"><i></i>Ready to replay</p><button class="button quiet" type="button" disabled>Replay unavailable</button></div><div class="notice-box warning"><b>Replay failed · sample state</b><p>The selected environment stopped responding at step 4. No evidence was saved. You can retry after checking the environment.</p><button class="text-button" type="button" data-notice="Retry preview is ready. Replay will ask again before saving evidence.">Review and retry</button></div>`
    },
    "Screen discovery": {
      intro: "Discover screens on an explicitly selected, authorized environment.", action: "Discover screens", actionMode: "discovery",
      body: `<div class="permission-banner"><b>Environment permission required</b><p>Screen discovery is available only for Local or an authorized project origin. Current target: QA Sample.</p><label><input type="checkbox" data-discovery-auth> I confirm this origin is authorized for discovery</label></div><div class="discovery-grid"><div class="discovery-empty"><p class="eyebrow">Screen inventory</p><h3>No discovery run yet</h3><p>Start discovery to build a reviewable list. This sample view has no live environment connection.</p></div><div class="discovery-loading"><p class="eyebrow">Loading state</p><p><span class="loading-dot"></span> Checking the authorized origin…</p><small>Cancel is available while a discovery job runs.</small><button class="text-button" type="button" data-notice="Sample discovery cancelled. No inventory was saved.">Cancel discovery</button></div></div><div class="notice-box danger-box"><b>Last attempt could not connect</b><p>Check the authorized origin, then retry. Existing screen inventory is unchanged.</p></div>`
    },
    "Project knowledge": {
      intro: "Review local project notes and their migration status.", action: "Add note",
      body: `<div class="knowledge-note"><p class="eyebrow">Current note · project scoped</p><h3>Checkout journey behavior</h3><p>The sample storefront allows one retry after a recoverable payment response. The success state includes an order reference and no payment details.</p><p class="long-copy">Long-content preview: This field can contain a detailed, multiline test setup, known limitations, selectors, environment assumptions, and supporting evidence. It remains readable at narrow widths, preserves line breaks, and provides scrolling within the content surface when a long captured trace is included. This is synthetic copy for layout review and contains no private project data. The new Document Library and retrieval experiences belong to the separate #235 design and migration plan.</p><div class="source-row"><span>Source <b>Manual note</b></span><span>Updated <b>Today, 08:50</b></span><span>Migration <b>Retain until approved</b></span></div><button class="button quiet" type="button" data-notice="A new note is saved locally as a draft. Verify and approve migration before moving it to #235.">Edit note</button></div><div class="knowledge-banner"><span class="route-key" aria-hidden="true"></span><p><b>Migration handoff to #235</b><br>Keep this current destination and its content intact while the new Document Library, Retrieval, Technical Notebook, and Research Sources designs are prepared.</p><a href="https://github.com/Mikerad1/ui_testing_tool/issues/235" target="_blank" rel="noreferrer">Open #235</a></div>`
    },
    Learnings: {
      intro: "Review captured learnings separately from verified project notes.", action: "Capture learning",
      body: `<div class="learning-card"><div><span class="status-label waiting"><i></i>Needs review</span><span class="scope-pill">Project · opt-in</span></div><h3>Retry banner appears after an intermittent response</h3><p>Observed in the sample QA flow at step 4. Verify against current build before reuse.</p><div class="source-row"><span>Captured <b>Today, 09:15</b></span><span>Evidence <b>1 transient run</b></span></div><div class="review-actions"><button class="button quiet" type="button" data-notice="Learning discarded from the pending review queue.">Discard</button><button class="button primary" type="button" data-notice="Learning marked verified in this sample. No storage action is performed.">Verify learning</button></div></div><div class="empty-state"><h3>No other verified learnings</h3><p>Verified learnings include evidence and a review date. Capture remains opt-in.</p></div>`
    }
  };

  function renderKnowledge(name) {
    const config = knowledgeViews[name];
    const panel = $("#view-knowledge .knowledge-layout .data-panel");
    if (!config || !panel) return;
    const actionAttrs = config.actionMode === "record" ? 'data-record-start="false"' : config.actionMode === "replay" ? "data-replay" : config.actionMode === "discovery" ? "data-discovery disabled" : `data-notice="${config.action} is available in this sample prototype; no live project data will be changed."`;
    panel.innerHTML = `<div class="panel-heading"><div><h2>${name}</h2><p>${config.intro}</p></div><button class="button primary" type="button" ${actionAttrs}>${config.action}</button></div>${config.body}`;
    const check = $("[data-discovery-auth]", panel);
    if (check) check.addEventListener("change", () => { $("[data-discovery]", panel).disabled = !check.checked; });
  }

  const settingViews = {
    "Runtime Config": `<p>Review saved settings and the effective local runtime. Changes are project-scoped.</p><div class="config-columns"><div><h3>Repositories</h3><div class="config-row"><span><b>Development</b><small>Required · storefront-web · base branch main</small></span><span class="status-label ready"><i></i>Ready</span></div><div class="config-row"><span><b>Test QA</b><small>Optional · not configured</small></span><span class="status-label needs"><i></i>Optional</span></div><div class="config-row"><span><b>Security QA</b><small>Optional · not configured</small></span><span class="status-label needs"><i></i>Optional</span></div></div><div><h3>Environments</h3><div class="config-row"><span><b>Local</b><small>127.0.0.1:3000 · sample safe data</small></span><span class="status-label ready"><i></i>Ready</span></div><div class="config-row"><span><b>Development</b><small>dev.sample.invalid · authorization required</small></span><span class="status-label ready"><i></i>Ready</span></div><div class="config-row"><span><b>QA · UAT</b><small>Not configured</small></span><span class="status-label needs"><i></i>Setup</span></div></div></div><div class="provider-ready"><h3>Provider readiness</h3><span>Codex · available</span><span>Copilot · sign-in required</span><span>Claude Code · available</span><button class="inline-link" type="button" data-notice="Provider skills show user/project scope and effective precedence.">Inspect skills</button></div><div class="custom-agent-entry"><div><h3>Custom agents and hooks</h3><p>Manage user-defined definitions and workflow triggers. This registry and hook list are empty by default.</p></div><button class="button quiet" type="button" data-view="agents">Open configuration</button></div><footer class="content-actions"><button class="button quiet" type="button" data-notice="Settings remain saved but require review before use.">Discard</button><button class="button primary" type="button" data-notice="Sample configuration validated; activation requires an intentional save.">Validate changes</button></footer>`,
    "Helper Status": `<p>See local helper availability and recover without losing saved project data.</p><div class="status-dashboard"><div class="status-card"><span class="status-label ready"><i></i>Ready</span><h3>Desktop helper</h3><p>Version 0.8 sample · listening on the configured local endpoint.</p><button class="button quiet" type="button" data-notice="Helper diagnostics copied as synthetic sample text.">Copy diagnostics</button></div><div class="status-card"><span class="status-label waiting"><i></i>Unavailable</span><h3>Copilot sign-in</h3><p>Provider authentication is required before starting Copilot work.</p><button class="button primary" type="button" data-notice="Sign-in opens only after a user chooses the provider.">Sign in</button></div></div><div class="notice-box danger-box"><b>Connection error sample</b><p>Helper heartbeat missed. Retry connection or open diagnostics; running sessions keep their last known state.</p><button class="text-button" type="button" data-notice="Retry failed in this offline prototype. Existing project data stays unchanged.">Retry connection</button></div>`,
    Coordination: `<p>Review ownership leases and safe recovery for concurrent sessions.</p><div class="config-row"><span><b>Checkout reliability review</b><small>Owner · Dev session · heartbeat 8 seconds ago</small></span><span class="status-label ready"><i></i>Active</span></div><div class="config-row"><span><b>Payment flow verification</b><small>Test QA · awaiting plan approval</small></span><span class="status-label waiting"><i></i>Waiting</span></div><div class="notice-box warning"><b>Lease conflict sample</b><p>A stale owner can be recovered only after its lease expires and a user confirms takeover. Active work is never silently reassigned.</p><button class="button quiet" type="button" data-notice="Takeover is unavailable until the lease expires and ownership is confirmed.">Review takeover</button></div><h3>Execution review</h3><ol class="activity-list"><li><time>09:49</time><div><strong>Implementation active</strong><small>Parent Dev session · sample event</small></div></li><li><time>09:45</time><div><strong>Child review completed</strong><small>Change reviewer · evidence linked</small></div></li></ol>`,
    "Shared Instance": `<p>Connect to a named local or approved shared instance with visible scope and permission.</p><div class="field-row"><label>Instance<select><option>Local sample instance</option><option disabled>Team QA instance · access required</option></select></label><label>Connection state<input value="Disconnected" readonly></label></div><div class="permission-banner"><b>Access request required</b><p>The selected team instance is not available to this sample user. Request membership before connecting.</p><button class="button quiet" type="button" data-notice="Access was not requested from a real service by this design prototype.">Request access</button></div><div class="empty-state"><h3>No active shared connection</h3><p>Local projects remain usable. Shared work displays its instance name, role, and policy on every session.</p></div>`,
    "Import / export": `<p>Move project data through a reviewable archive with a contents list and validation.</p><div class="transfer-cards"><article class="status-card"><h3>Export project</h3><p>Includes project settings, flows, groups, and selected knowledge. Secrets and transient results are excluded.</p><button class="button primary" type="button" data-notice="Export preview lists project data only. A file download is not performed in this prototype.">Preview export</button></article><article class="status-card"><h3>Import archive</h3><label>Archive file<input type="file" accept=".zip,.json" disabled aria-describedby="import-disabled-note"></label><p id="import-disabled-note" class="field-help">Import is disabled until a valid archive is selected.</p><button class="button quiet" type="button" disabled>Validate archive</button></article></div><div class="notice-box warning"><b>Import error sample</b><p>Archive manifest is missing a schema version. Existing project data has not changed.</p></div>`,
    "QA Policy": `<p>Define role permissions, target authorization, review gates, and result persistence.</p><div class="policy-matrix"><div><b>Capability</b><b>Dev</b><b>Test QA</b><b>Security QA</b></div><div><span>Source edits</span><span>Allowed</span><span>Separate repo</span><span>Disabled</span></div><div><span>Browser execution</span><span>Authorized target</span><span>Authorized target</span><span>Disabled</span></div><div><span>Persist results</span><span>Project repo</span><span>Consent per run</span><span>Consent per run</span></div><div><span>External publish</span><span>Explicit action</span><span>Explicit action</span><span>Disabled</span></div></div><label class="check-label policy-check"><input type="checkbox" checked> Require explicit result consent when a role repository is missing</label><div class="review-actions"><button class="button quiet" type="button" data-notice="Policy changes remain an unsaved draft.">Discard draft</button><button class="button primary" type="button" data-notice="QA policy saved for the sample project only.">Save policy</button></div>`,
    "Desktop Tools": `<p>Review available local tools before granting them to a project or provider.</p><div class="config-row"><span><b>Browser automation</b><small>Chromium · QA Sample origin allowlist required</small></span><span class="status-label ready"><i></i>Available</span></div><div class="config-row"><span><b>Screen capture</b><small>Redaction rules enabled · transient by default</small></span><span class="status-label ready"><i></i>Available</span></div><div class="config-row"><span><b>Shell runner</b><small>Dev only · confirm command and worktree</small></span><span class="status-label waiting"><i></i>Permission gate</span></div><div class="config-row"><span><b>Network access</b><small>Disabled unless destination is explicitly authorized</small></span><span class="status-label needs"><i></i>Disabled</span></div><div class="notice-box warning"><b>Permission boundary</b><p>Tool availability does not grant tool permission. The session presents the exact action and destination before execution.</p></div><button class="button quiet" type="button" data-notice="Tool configuration remains a project draft until saved by an authorized user.">Review unsaved tool changes</button>`
  };

  function renderSetting(name) {
    const content = $("#settings-content");
    content.innerHTML = `<p class="eyebrow">${name} · Sample Storefront</p><h2>${name === "Runtime Config" ? "Repositories and environments" : name}</h2>${settingViews[name]}<p class="sample-footnote">Sample only · changes are not written to project configuration.</p>`;
  }

  const params = new URLSearchParams(location.search);
  if (currentView === "knowledge") {
    const requestedKnowledge = params.get("knowledge");
    if (requestedKnowledge && knowledgeViews[requestedKnowledge]) $(`[data-knowledge="${CSS.escape(requestedKnowledge)}"]`).click();
  }
  if (currentView === "settings") {
    const requestedSetting = params.get("setting");
    if (requestedSetting && settingViews[requestedSetting]) $(`[data-setting="${CSS.escape(requestedSetting)}"]`).click();
  }

  // The side-chat stop control is deliberately independent of the primary session.
  const stop = $$(".chat-actions .button").find((button) => button.textContent.trim() === "Stop response");
  if (stop) stop.dataset.stopChat = "";

  // Add direct ownership and state labels to the session route for assistive technology.
  $$(".workflow-step").forEach((step) => step.setAttribute("aria-current", step.classList.contains("current") ? "step" : "false"));
})();
