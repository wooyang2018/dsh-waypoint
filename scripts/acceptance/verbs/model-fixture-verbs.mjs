/**
 * A scripted model endpoint on the remote host's loopback.
 *
 * The continuation acceptance scenario needs a real model request to reach the
 * same end state DSH itself produces on a dropped stream: a `STREAM_CLOSED`
 * turn/end that leaves the composer's retry control visible. A scripted
 * DeepSeek-Messages SSE peer does that without a provider credential, and it
 * proves the second request is a continuation by counting main requests and
 * checking that the original prompt is still in their history.
 *
 * The fixture binds only 127.0.0.1, writes a fixed path on the remote host, and
 * logs request facts without headers, keys, or prompt text.
 *
 * @module scripts/acceptance/verbs/model-fixture-verbs
 */
import { exact } from '../checks.mjs'
import { sshRun } from '../env.mjs'
import { field } from './verb-context.mjs'

/** @typedef {import('./verbs.mjs').VerbContext} VerbContext */

/** Account for the script by path, including a stale copy from a previous run. */
const FIXTURE_SCRIPT = '/tmp/wp-acceptance-model-fixture.py'
const FIXTURE_CONFIG = '/tmp/wp-acceptance-model-fixture-config.json'
const FIXTURE_LOG = '/tmp/wp-acceptance-model-fixture.log'
const FIXTURE_REQUESTS = '/tmp/wp-acceptance-model-fixture-requests.jsonl'
const FIXTURE_PID = '/tmp/wp-acceptance-model-fixture.pid'

const FIXTURE = [
  'import json, sys, threading',
  'from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer',
  "with open('/tmp/wp-acceptance-model-fixture-config.json', encoding='utf-8') as handle:",
  '    CONFIG = json.load(handle)',
  "LOG_PATH = '/tmp/wp-acceptance-model-fixture-requests.jsonl'",
  'LOCK = threading.RLock()',
  'STATE = {"main": 0}',
  '',
  'def record(entry):',
  '    with LOCK:',
  "        with open(LOG_PATH, 'a', encoding='utf-8') as handle:",
  '            handle.write(json.dumps(entry, ensure_ascii=True) + "\\n")',
  '            handle.flush()',
  '',
  'def has_anchor(body):',
  "    try:",
  "        return CONFIG['anchor'] in json.dumps(body, ensure_ascii=False)",
  '    except Exception:',
  '        return False',
  '',
  'def tool_result_facts(body):',
  '    found = False',
  '    error = False',
  '    messages = body.get("messages")',
  '    if not isinstance(messages, list):',
  '        return found, error',
  '    for message in messages:',
  '        if not isinstance(message, dict):',
  '            continue',
  '        content = message.get("content")',
  '        if not isinstance(content, list):',
  '            continue',
  '        for block in content:',
  '            if not isinstance(block, dict) or block.get("type") != "tool_result":',
  '                continue',
  '            if block.get("tool_use_id") != CONFIG.get("toolId"):',
  '                continue',
  '            found = True',
  '            if block.get("is_error") is True:',
  '                error = True',
  '    return found, error',
  '',
  'class Handler(BaseHTTPRequestHandler):',
  '    protocol_version = "HTTP/1.0"',
  '    def log_message(self, *args):',
  '        pass',
  '    def event(self, event_type, fields):',
  '        payload = dict(fields)',
  "        payload['type'] = event_type",
  "        frame = 'event: ' + event_type + '\\ndata: ' + json.dumps(payload, ensure_ascii=False) + '\\n\\n'",
  '        self.wfile.write(frame.encode("utf-8"))',
  '        self.wfile.flush()',
  '    def begin(self):',
  '        self.send_response(200)',
  '        self.send_header("Content-Type", "text/event-stream; charset=utf-8")',
  '        self.send_header("Cache-Control", "no-cache")',
  '        self.send_header("Connection", "close")',
  '        self.end_headers()',
  '    def complete(self, text):',
  '        self.begin()',
  '        self.event("message_start", {"message": {"usage": {"input_tokens": 12, "output_tokens": 0}}})',
  '        self.event("content_block_start", {"index": 0, "content_block": {"type": "text", "text": ""}})',
  '        self.event("content_block_delta", {"index": 0, "delta": {"type": "text_delta", "text": text}})',
  '        self.event("content_block_stop", {"index": 0})',
  '        self.event("message_delta", {"delta": {"stop_reason": "end_turn"}, "usage": {"output_tokens": 2}})',
  '        self.event("message_stop", {})',
  '        self.close_connection = True',
  '    def tool_use(self, tool_id, tool_input):',
  '        self.begin()',
  '        self.event("message_start", {"message": {"usage": {"input_tokens": 12, "output_tokens": 0}}})',
  '        self.event("content_block_start", {"index": 0, "content_block": {"type": "tool_use", "id": tool_id, "name": str(CONFIG.get("toolName") or "bash"), "input": tool_input}})',
  '        self.event("content_block_stop", {"index": 0})',
  '        self.event("message_delta", {"delta": {"stop_reason": "tool_use"}, "usage": {"output_tokens": 5}})',
  '        self.event("message_stop", {})',
  '        self.close_connection = True',
  '    def fail_after_partial(self):',
  '        self.begin()',
  '        self.event("message_start", {"message": {"usage": {"input_tokens": 12, "output_tokens": 0}}})',
  '        self.event("content_block_start", {"index": 0, "content_block": {"type": "text", "text": ""}})',
  '        self.event("content_block_delta", {"index": 0, "delta": {"type": "text_delta", "text": str(CONFIG["partial"])}})',
  '        self.event("content_block_stop", {"index": 0})',
  '        # End cleanly without message_delta/message_stop: DSH reports STREAM_CLOSED.',
  '        self.close_connection = True',
  '    def do_POST(self):',
  '        length = int(self.headers.get("Content-Length") or 0)',
  '        raw = self.rfile.read(length) if length > 0 else b""',
  '        path = self.path.split("?", 1)[0]',
  '        if path not in ("/v1/messages", "/messages"):',
  '            record({"kind": "unknown", "method": "POST", "path": path})',
  '            self.send_response(404)',
  '            self.send_header("Content-Length", "0")',
  '            self.end_headers()',
  '            return',
  '        try:',
  '            body = json.loads(raw.decode("utf-8"))',
  '        except Exception:',
  '            body = {}',
  '        if not isinstance(body, dict):',
  '            body = {}',
  '        system = body.get("system", "")',
  '        if not isinstance(system, str):',
  '            system = ""',
  '        serialized = json.dumps(body, ensure_ascii=False)',
  '        title_request = ("Create a concise title for an AI coding-assistant session" in system',
  '            or "Generate the session title from this JSON array of human messages" in serialized)',
  '        if title_request:',
  '            record({"kind": "title", "hasAnchor": has_anchor(body)})',
  '            self.complete(str(CONFIG["title"]))',
  '            return',
  '        has_tool_result, tool_result_error = tool_result_facts(body)',
  '        with LOCK:',
  '            STATE["main"] += 1',
  '            index = STATE["main"]',
  '            record({"kind": "main", "index": index, "hasAnchor": has_anchor(body)})',
  '        if CONFIG.get("toolUse"):',
  '            if CONFIG.get("warmup") and index == 1:',
  '                self.complete("WP-WARMUP-READY")',
  '            elif index == (2 if CONFIG.get("warmup") else 1) and not has_tool_result:',
  '                self.tool_use(str(CONFIG["toolId"]), CONFIG.get("toolInput") or {"command": str(CONFIG["toolCommand"])})',
  '            elif has_tool_result:',
  '                record({"kind": "toolResult", "isError": tool_result_error})',
  '                self.complete(str(CONFIG["reply"]))',
  '            else:',
  '                self.complete("WP-NO-TOOL-RESULT")',
  '        elif index == 1:',
  '            self.fail_after_partial()',
  '        else:',
  '            self.complete(str(CONFIG["reply"]))',
  '',
  "server = ThreadingHTTPServer(('127.0.0.1', int(sys.argv[1])), Handler)",
  'server.daemon_threads = True',
  "print('READY', flush=True)",
  'try:',
  '    server.serve_forever()',
  'except KeyboardInterrupt:',
  '    pass',
].join('\n')

/** @type {Record<string, (context: VerbContext) => Promise<Record<string, unknown>>>} */
export const MODEL_FIXTURE_VERBS = {
  /**
   * Start (or replace) the scripted model endpoint on the remote loopback.
   *
   * @param {VerbContext} context
   * @returns {Promise<Record<string, unknown>>}
   */
  'model.start-scripted': async context => {
    const port = typeof context.args.port === 'number' ? context.args.port : 27_901
    const config = {
      anchor: String(context.args.anchor ?? ''),
      partial: String(context.args.partial ?? 'WP-PARTIAL-VISIBLE'),
      title: String(context.args.title ?? 'WP Continuation'),
      reply: String(context.args.reply ?? 'WP-CONTINUED-42'),
      toolUse: context.args.toolUse === true,
      warmup: context.args.warmup === true,
      toolCommand: String(context.args.toolCommand ?? 'printf WP-BASH-OMITTED-OK'),
      toolId: String(context.args.toolId ?? 'toolu_wp_omitted_description'),
      toolName: String(context.args.toolName ?? 'bash'),
      toolInput: context.args.toolInput !== null && typeof context.args.toolInput === 'object'
        ? context.args.toolInput
        : null,
    }
    const encoded = Buffer.from(JSON.stringify(config), 'utf8').toString('base64')
    context.scratch.scriptedModelPort = port
    context.scratch.scriptedModelReply = config.reply
    const script = [
      'set +e',
      `OLD=$(cat ${FIXTURE_PID} 2>/dev/null)`,
      'if [ -n "$OLD" ]; then kill "$OLD" 2>/dev/null; sleep 0.3; fi',
      `pkill -f "${FIXTURE_SCRIPT}" 2>/dev/null`,
      'sleep 0.2',
      `cat > ${FIXTURE_SCRIPT} <<'PY'`,
      FIXTURE,
      'PY',
      `printf '%s' '${encoded}' | base64 -d > ${FIXTURE_CONFIG}`,
      `: > ${FIXTURE_LOG}`,
      `: > ${FIXTURE_REQUESTS}`,
      `nohup python3 ${FIXTURE_SCRIPT} ${String(port)} >> ${FIXTURE_LOG} 2>&1 &`,
      'PID=$!',
      `echo "$PID" > ${FIXTURE_PID}`,
      'for i in $(seq 1 40); do',
      `  grep -q READY ${FIXTURE_LOG} 2>/dev/null && break`,
      '  sleep 0.25',
      'done',
      'echo "pid=$PID"',
      `grep -q READY ${FIXTURE_LOG} && echo "ready=yes" || echo "ready=no"`,
      `tail -n 3 ${FIXTURE_LOG} 2>/dev/null | tr '\\n' ' ' | sed 's/^/detail=/'`,
    ].join('\n')
    const output = await sshRun(context.destination, script, { timeoutMs: 30_000 })
    const pid = Number(field(output, 'pid'))
    const ready = field(output, 'ready') === 'yes'
    const detail = field(output, 'detail')
    exact(
      context.checks,
      `${context.step}.core.ready`,
      'the scripted model endpoint answers on the remote loopback',
      ready,
      `${pid > 0 ? String(pid) : 'no pid'} on ${String(port)}${detail === '' ? '' : `; ${detail}`}`,
    )
    return { ready, pid, port }
  },

  /**
   * Stop the scripted endpoint and confirm no copy remains.
   *
   * @param {VerbContext} context
   * @returns {Promise<Record<string, unknown>>}
   */
  'model.stop-scripted': async context => {
    const script = [
      'set +e',
      `PID=$(cat ${FIXTURE_PID} 2>/dev/null)`,
      'if [ -n "$PID" ]; then kill "$PID" 2>/dev/null; fi',
      `pkill -f "${FIXTURE_SCRIPT}" 2>/dev/null`,
      'sleep 0.3',
      'if [ -n "$PID" ] && kill -0 "$PID" 2>/dev/null; then echo stopped=no; else echo stopped=yes; fi',
      `rm -f ${FIXTURE_PID} ${FIXTURE_CONFIG}`,
    ].join('\n')
    const output = await sshRun(context.destination, script, { timeoutMs: 20_000 })
    const stopped = field(output, 'stopped') === 'yes'
    context.scratch.scriptedModelPort = undefined
    exact(context.checks, `${context.step}.core.stopped`, 'the scripted model endpoint is gone', stopped, stopped ? 'stopped' : 'still running')
    return { stopped }
  },

  /**
   * Read the request facts the fixture recorded. No headers, keys or prompt
   * bodies are logged by the fixture; only the category, count and anchor hit.
   *
   * @param {VerbContext} context
   * @returns {Promise<Record<string, unknown>>}
   */
  'model.scripted-requests': async context => {
    const output = await sshRun(context.destination, `cat ${FIXTURE_REQUESTS} 2>/dev/null`, { timeoutMs: 20_000 })
    /** @type {Record<string, unknown>[]} */
    const entries = []
    for (const line of String(output).split(/\r?\n/u)) {
      if (line.trim() === '') continue
      try {
        const parsed = JSON.parse(line)
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
          entries.push(/** @type {Record<string, unknown>} */ (parsed))
        }
      } catch {
        // A truncated line from a crash is not evidence of a request.
      }
    }
    const kindOf = (/** @type {Record<string, unknown>} */ entry) => String(entry.kind ?? '')
    const mains = entries.filter(entry => kindOf(entry) === 'main')
    const answer = {
      mainRequests: mains.length,
      titleRequests: entries.filter(entry => kindOf(entry) === 'title').length,
      unknownRequests: entries.filter(entry => kindOf(entry) === 'unknown').length,
      mainWithAnchor: mains.filter(entry => entry.hasAnchor === true).length,
      toolResultRequests: entries.filter(entry => kindOf(entry) === 'toolResult').length,
      toolResultErrors: entries.filter(entry => kindOf(entry) === 'toolResult' && entry.isError === true).length,
    }
    exact(
      context.checks,
      `${context.step}.core.readable`,
      'the scripted model request log answered',
      true,
      `${String(mains.length)} main request(s)`,
    )
    return answer
  },
}
