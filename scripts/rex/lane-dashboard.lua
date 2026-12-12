-- Opens the Lane dashboard in a floating layer over the current tab.
-- The installer places the editable shortcut in init.lua.

local TERMINAL = "com.superlogical.terminal"
local LABEL = "lane-dashboard"

-- Read from the Rex server's environment when the config loads.
local LANE = os.getenv("LANE_BIN")
if LANE == nil or LANE == "" then
  LANE = "lane"
end

local function find_block(window, matches)
  for _, layer in ipairs(window.layers or {}) do
    for _, block in ipairs(layer.blocks or {}) do
      if matches(block) then
        return block, layer
      end
    end
  end
end

-- The app keeps its own current tab, which can differ from the session's
-- active window, so the layer goes into the tab of the pane the key was
-- pressed in.
local function target_window(view, block_id)
  for _, window in ipairs(view.windows or {}) do
    local holds_block = find_block(window, function(block)
      return block.block_id == block_id
    end)
    if holds_block then
      return window
    end
  end
  for _, window in ipairs(view.windows or {}) do
    if window.window_id == view.active_window_id then
      return window
    end
  end
end

local function process(block_id)
  return rex.block.call(TERMINAL, "process", { block_id = block_id })
end

-- A dashboard that fails at startup leaves its block open with the error.
local function still_running(block_id)
  local report = process(block_id)
  return report ~= nil and report.last_exit == nil
end

local function working_dir(block_id)
  local pwd = rex.block.call(TERMINAL, "pwd", { block_id = block_id })
  if pwd and pwd.pwd and pwd.pwd ~= "" then
    return (pwd.pwd:gsub("^file://[^/]*", ""))
  end
  local report = process(block_id) or {}
  return (report.foreground or {}).cwd or (report.child or {}).cwd
end

local function dashboard_command(cwd, extra)
  local command = { LANE, "dashboard" }
  -- A launchd or systemd server may lack the user's bin directories.
  -- A Mac client can open the layer on a native Windows or WSL server.
  local windows = package.config:sub(1, 1) == "\\"
  if cwd and cwd ~= "" then
    windows = cwd:match("^/?%a:[/\\]") or cwd:match("^\\\\")
  end
  if not windows then
    command = { "sh", "-c",
      'export PATH="$HOME/.local/bin:$PATH:$HOME/.local/share/mise/shims:/opt/homebrew/bin:/usr/local/bin"; exec "$@"',
      LABEL, LANE, "dashboard" }
  end
  for _, arg in ipairs(extra or {}) do
    if type(arg) ~= "string" then
      error("lane_dashboard: args must be an array of strings", 0)
    end
    table.insert(command, arg)
  end
  return command
end

rex.action{
  name = "lane_dashboard",
  title = "Lane: Open Dashboard",
  description = "Show Lane's worktrees and agents in a floating layer.",
  category = "Lane",
  keywords = "lane worktrees agents dashboard",
  args = { args = "array?" },
  run = function(ctx, args)
    local view, err = rex.session.view{}
    if view == nil then
      error(err, 0)
    end
    local window = target_window(view, ctx.block_id)
    if window == nil then
      error("no window to open the dashboard in", 0)
    end
    local origin = ctx.block_id or window.focused_block_id
    local cwd = origin and working_dir(origin)
    local command = dashboard_command(cwd, args.args)
    local existing, existing_layer = find_block(window, function(block)
      return block.label == LABEL
    end)
    if existing ~= nil then
      if still_running(existing.block_id) then
        rex.session.focus_block{ block_id = existing.block_id }
        return { block_id = existing.block_id }
      end
      rex.session.close_layer{ layer_id = existing_layer.layer_id }
    end

    local options = { command = command, cwd = cwd }
    if origin ~= nil then
      -- The dashboard's own block is the focused one while it runs, so it
      -- learns here which pane it was opened from.
      options.env = { LANE_REX_ORIGIN_BLOCK = origin }
    end

    local layer, layer_err = rex.session.new_layer{
      window_id = window.window_id,
      bounds = { 0.05, 0.05, 0.9, 0.9 },
      focus = true,
      layout = {
        block = { flavor = TERMINAL .. ".shell", label = LABEL, options = options },
      },
    }
    if layer == nil then
      error(layer_err, 0)
    end
    return { layer_id = layer.layer_id, block_id = layer.block_ids[1] }
  end,
}
