## External quality benchmarks for non-text modalities.
##
## The price pages answer "what does it cost"; this module answers "how good is
## it" from sources that are actually reproducible. Nothing here is measured by
## us — every number is lifted from a public leaderboard and carries its source
## and publication date so a reader can check it.
##
## Three boards so far:
##
##   vision  LMArena image leaderboard (pairwise human preference, Elo).
##           Published as a parquet dataset; we read it through the HF
##           datasets-server JSON API so no parquet decoder is needed.
##   asr     Open ASR Leaderboard (hf-audio). Average word error rate across
##           AMI / Earnings22 / GigaSpeech / SPGISpeech / URGENT24 / VoxPopuli
##           and two private sets. The results CSVs are gated, so the numbers
##           are read from the public Gradio app's own table endpoint.
##   tts     Open TTS Leaderboard (hf-audio). Average error rate + UTMOS
##           naturalness on Seed-TTS / CV3-Eval / MiniMax / Neyshekar / ZTTS2.
##           Same Gradio endpoint, same gating reason.
##
## Keep the fetch layer dumb: each proc returns rows, the assembler decides the
## shape. A board that fails to fetch is skipped with a warning rather than
## aborting the run — a stale benchmark file beats no site refresh.

import std/[algorithm, httpclient, json, math, os, strutils, tables, times, uri]

import types

const
  BenchmarksPath* = "docs/data/benchmarks.json"
  LmArenaApi = "https://datasets-server.huggingface.co/rows"
  LmArenaDataset = "lmarena-ai/leaderboard-dataset"
  AsrHost = "hf-audio-open-asr-leaderboard.hf.space"
  TtsHost = "hf-audio-open-tts-leaderboard.hf.space"
  PageSize = 100

type
  AudioRow = object
    model: string
    org: string
    score: float
    detail: string
    license: string
    size: string
    langs: string
    orId: string
    link: string

# --------------------------------------------------------------------------
# HTTP
# --------------------------------------------------------------------------

proc newClient(): HttpClient =
  ## One client for the whole run: TLS setup is the expensive part, and every
  ## host here speaks plain HTTPS with the system CA store.
  newHttpClient(headers = newHttpHeaders({
    "Accept": "application/json",
    "User-Agent": "ai-model-tracker/1.0"
  }), timeout = 60_000)

proc getText(c: HttpClient, url: string, attempts = 4): string =
  ## The HF datasets API rate-limits a paging loop, so back off and retry
  ## instead of dropping a whole board for one 429.
  var delay = 2.0
  for attempt in 1 .. attempts:
    try:
      return c.getContent(url)
    except CatchableError as exc:
      if attempt == attempts: raise exc
      stderr.writeLine("  retry " & $attempt & " after " & exc.msg)
      sleep(int(delay * 1000))
      delay *= 2
  ""

proc getJson(c: HttpClient, url: string): JsonNode =
  parseJson(c.getText(url))

proc gradioCall(c: HttpClient, host, fn: string, data: JsonNode): JsonNode =
  ## Gradio's call API is two steps: POST the arguments, then GET the event
  ## stream for the answer. These two apps return a single terminal event, so
  ## the last `data:` line is the payload.
  let start = c.request("https://" & host & "/gradio_api/call/" & fn,
    httpMethod = HttpPost, body = $data,
    headers = newHttpHeaders({"Content-Type": "application/json"}))
  let eventId = parseJson(start.body)["event_id"].getStr

  let stream = c.getContent("https://" & host & "/gradio_api/call/" & fn & "/" & eventId)

  var lastData = ""
  for line in stream.splitLines():
    if line.startsWith("data: "):
      lastData = line[6 .. ^1]
  if lastData.len == 0:
    raise newException(CatchableError, "gradio " & fn & " returned no data event")
  let parsed = parseJson(lastData)
  # A component envelope is always a JSON array; upstream occasionally answers a
  # board with a bare `null`. Raise a *catchable* error so writeBenchmarks drops
  # that board gracefully, instead of tripping a FieldDefect on `.elems` — a
  # Defect that `except CatchableError` cannot catch and that aborts the whole
  # generator (leaving the site stale on every run).
  if parsed.kind != JArray:
    raise newException(CatchableError, "gradio " & fn & " returned a non-array payload")
  parsed

# --------------------------------------------------------------------------
# Name matching against OpenRouter ids
# --------------------------------------------------------------------------

const OrgAliases = {
  "alibaba": "qwen",
  "mistral": "mistralai",
  "x-ai": "xai",
  "xai": "xai",
  "meta-llama": "meta",
  "zhipu": "z-ai"
}.toTable

proc squash(s: string): string =
  ## Lowercase and drop everything that is not a letter or digit, so
  ## "Claude Fable 5.1 (Max)" and "anthropic/claude-fable-5.1" agree.
  for c in s.toLowerAscii():
    if c.isAlphaNumeric:
      result.add(c)

proc stripEffort(name: string): string =
  ## "(High)" / "(Max)" / "(Low)" are routing-effort suffixes, not part of the
  ## model identity — the underlying weights are what the leaderboard ranks.
  var s = name.strip()
  let open = s.find('(')
  if open >= 0:
    s = s[0 ..< open]
  s.strip()

proc normalizeOrg(org: string): string =
  let key = org.toLowerAscii().strip()
  if OrgAliases.hasKey(key): OrgAliases[key] else: squash(key)

type OrIndex = object
  byOrgModel: Table[string, string]
  byModel: Table[string, string]

proc buildIndex(models: seq[ModelRow]): OrIndex =
  for m in models:
    let parts = m.id.split('/')
    let idOrg = if parts.len > 0: parts[0] else: ""
    let idModel = if parts.len > 1: parts[^1] else: m.id
    result.byOrgModel[normalizeOrg(idOrg) & "|" & squash(idModel)] = m.id
    if not result.byModel.hasKey(squash(idModel)):
      result.byModel[squash(idModel)] = m.id

proc matchOpenRouter(index: OrIndex, model, org: string): string =
  let name = squash(stripEffort(model))
  let key = normalizeOrg(org) & "|" & name
  if index.byOrgModel.hasKey(key):
    return index.byOrgModel[key]
  # Fall back to the bare model name. Distinctive names ("gemini-4-neon") are
  # safe; a generic one that matches nothing simply stays unmatched.
  if index.byModel.hasKey(name):
    return index.byModel[name]
  ""

# --------------------------------------------------------------------------
# LMArena
# --------------------------------------------------------------------------

proc lmArenaCount(c: HttpClient, configId: string): int =
  let url = LmArenaApi & "?dataset=" & encodeUrl(LmArenaDataset) &
            "&config=" & configId & "&split=latest&offset=0&length=1"
  c.getJson(url)["num_rows_total"].getInt

proc fetchLmArena(c: HttpClient, configId: string): seq[JsonNode] =
  ## Rows arrive with a `category` field marking the sub-board ("overall",
  ## "ocr", "diagram", ...). We keep them all and group in the assembler.
  let total = lmArenaCount(c, configId)
  var offset = 0
  while offset < total:
    let url = LmArenaApi & "?dataset=" & encodeUrl(LmArenaDataset) &
              "&config=" & configId & "&split=latest&offset=" & $offset &
              "&length=" & $PageSize
    let page = c.getJson(url)
    for row in page["rows"].elems:
      result.add(row["row"])
    offset += PageSize

proc latestDate(rows: seq[JsonNode]): string =
  ## Some rows carry a stale publish date from an earlier snapshot; the board
  ## as a whole is as fresh as its newest row.
  for row in rows:
    let d = row["leaderboard_publish_date"].getStr
    if d > result: result = d

const VisionLabels = {
  "overall": "Overall",
  "english": "English",
  "chinese": "Chinese",
  "ocr": "OCR",
  "diagram": "Diagrams",
  "homework": "Homework",
  "captioning": "Captioning",
  "entity_recognition": "Entity recognition",
  "creative_writing": "Creative writing",
  "creative_writing_vision": "Creative writing (vision)",
  "humor": "Humor"
}.toTable

const VisionOrder = ["overall", "english", "chinese", "ocr", "diagram",
                     "homework", "captioning", "entity_recognition",
                     "creative_writing", "creative_writing_vision", "humor"]

proc buildVisionGroups(rows: seq[JsonNode], index: OrIndex): JsonNode =
  result = newJArray()
  for cat in VisionOrder:
    var list: seq[JsonNode] = @[]
    for row in rows:
      if row["category"].getStr == cat:
        list.add(row)
    if list.len == 0: continue
    list.sort(proc(a, b: JsonNode): int = cmp(a["rank"].getInt, b["rank"].getInt))

    var outRows = newJArray()
    for row in list:
      let name = row["model_name"].getStr
      let org = row["organization"].getStr
      outRows.add(%*{
        "rank": row["rank"].getInt,
        "model": name,
        "org": org,
        "score": row["rating"].getFloat,
        "votes": row["vote_count"].getFloat.int,
        "license": row["license"].getStr,
        "or_id": matchOpenRouter(index, name, org)
      })
    result.add(%*{
      "id": cat,
      "label": if VisionLabels.hasKey(cat): VisionLabels[cat] else: cat,
      "rows": outRows
    })

# --------------------------------------------------------------------------
# Audio
# --------------------------------------------------------------------------

proc anchorHref(s: string): string =
  ## The HF boards render the model id as an <a>; the href is the canonical
  ## repo URL, which we keep as the row's link.
  let marker = "href=\""
  let start = s.find(marker)
  if start < 0: return ""
  let hrefStart = start + marker.len
  let stop = s.find('"', hrefStart)
  if stop < 0: return ""
  s[hrefStart ..< stop]

proc HTML = discard
proc stripTags(s: string): string =
  ## Drop every HTML tag but keep the anchor text: "<a href=...>org/name</a>
  ## <span>NEW</span>" -> "org/name". The boards also append marker glyphs and
  ## footnote superscripts, which are noise on our page.
  var inTag = false
  var body = ""
  for ch in s:
    case ch
    of '<': inTag = true
    of '>': inTag = false
    else:
      if not inTag: body.add(ch)
  for marker in ["\u{1F917}", "\u{1F3A4}", "\u{1F9E9}", "\u{00B9}", "\u{00B2}", "\u{00B3}"]:
    body = body.replace(marker, "")
  body = body.replace("NEW", "")
  body.strip()

proc cleanLicense(s: string): string =
  ## Licenses arrive JSON-quoted from the table cells: "apache-2.0" -> apache-2.0
  s.strip(chars = {'"', '\'', ' '})

proc tableOf(node: JsonNode): JsonNode =
  ## Gradio returns a component envelope; the table lives in "value".
  if node.kind != JArray:
    return newJObject()
  for item in node.elems:
    if item.kind == JObject and item.hasKey("value") and
       item["value"].kind == JObject and item["value"].hasKey("headers"):
      return item["value"]
  newJObject()

proc tableDataRows(table: JsonNode): seq[JsonNode] =
  ## The table's row list, or an empty seq when the board came back malformed.
  if table.kind == JObject and table.hasKey("data") and
     table["data"].kind == JArray:
    return table["data"].elems
  @[]

proc tableHeaders(table: JsonNode): seq[string] =
  if table.kind != JObject or not table.hasKey("headers") or
     table["headers"].kind != JArray:
    return @[]
  for h in table["headers"].elems:
    result.add(h.getStr)

proc parseFloatCell(node: JsonNode): float =
  case node.kind
  of JFloat: node.getFloat
  of JInt: node.getInt.float
  of JString:
    let s = node.getStr.strip()
    try: parseFloat(s) except ValueError: NaN
  else: NaN

proc cell(components: seq[JsonNode], headers: seq[string], name: string): string =
  ## Positional lookup by header name, so a column inserted upstream doesn't
  ## silently shift every value on the board.
  for i, h in headers:
    if h == name and i < components.len:
      return $components[i]
  ""

proc findByHeader(components: seq[JsonNode], headers: seq[string], prefix: string): float =
  for i, h in headers:
    if h.startsWith(prefix) and i < components.len:
      return parseFloatCell(components[i])
  NaN

proc asrBoard(c: HttpClient, index: OrIndex): JsonNode =
  var data = newJArray()
  data.add(%"latest")
  data.add(newJNull())
  data.add(newJArray())          # proprietary API models hidden: rank open weights
  data.add(%false)               # show_llm
  data.add(%*["RTFx ⬆️️", "AMI-Cleaned", "Earnings22-Cleaned-AA-chunked",
              "Gigaspeech-Cleaned", "SPGISpeech", "URGENT24",
              "Voice Arena Monsoon", "Voxpopuli-AA-Cleaned",
              "Private (scripted)", "Private (conversational)",
              "License", "Size (B)"])
  data.add(%33.7)                # max size (B); the app caps here

  let table = tableOf(c.gradioCall(AsrHost, "_main_table_update", %*{"data": data}))
  let headers = tableHeaders(table)

  var rows: seq[AudioRow] = @[]
  for line in tableDataRows(table):
    var cells: seq[JsonNode] = @[]
    for c in line.elems: cells.add(c)
    let wer = findByHeader(cells, headers, "Average WER")
    if classify(wer) == fcNan: continue
    let model = stripTags(cells[2].getStr)
    let link = anchorHref(cells[2].getStr)
    let parts = model.split('/')
    let org = if parts.len > 1: parts[0] else: ""
    let rtfx = findByHeader(cells, headers, "RTFx")
    var detail = ""
    if classify(rtfx) != fcNan: detail = "RTFx " & $rtfx
    rows.add(AudioRow(
      model: model,
      org: org,
      score: wer,
      detail: detail,
      license: cleanLicense(stripTags(cell(cells, headers, "License"))),
      size: stripTags(cell(cells, headers, "Size (B)")),
      orId: matchOpenRouter(index, if parts.len > 1: parts[^1] else: model, org),
      link: link
    ))

  rows.sort(proc(a, b: AudioRow): int = cmp(a.score, b.score))
  var outRows = newJArray()
  for i, r in rows:
    outRows.add(%*{
      "rank": i + 1, "model": r.model, "org": r.org, "score": r.score,
      "detail": r.detail, "license": r.license, "size": r.size, "or_id": r.orId,
      "link": r.link
    })
  %*{
    "id": "asr",
    "title": "Speech recognition",
    "metric": "Word error rate",
    "metric_short": "WER",
    "better": "lower",
    "kind": "error",
    "source": "Open ASR Leaderboard",
    "source_url": "https://huggingface.co/spaces/hf-audio/open_asr_leaderboard",
    "as_of": "",
    "groups": [{"id": "english_short", "label": "English (short-form)", "rows": outRows}]
  }

proc ttsBoard(c: HttpClient, index: OrIndex): JsonNode =
  var data = newJArray()
  data.add(%"latest")
  data.add(newJNull())
  data.add(%35.3)
  data.add(%10)                  # top_n (the table returns everything regardless)
  data.add(%*["🇬🇧 English"])
  data.add(%*["Seed-TTS", "CV3-Eval", "MiniMax", "Neyshekar", "ZTTS2-Mini-clean"])
  data.add(%false)               # voice cloning off: rank the base voices
  data.add(newJArray())

  let table = tableOf(c.gradioCall(TtsHost, "_refresh_leaderboard", %*{"data": data}))
  let headers = tableHeaders(table)

  var rows: seq[AudioRow] = @[]
  for line in tableDataRows(table):
    var cells: seq[JsonNode] = @[]
    for c in line.elems: cells.add(c)
    let er = findByHeader(cells, headers, "Average ER")
    if classify(er) == fcNan: continue
    let model = stripTags(cells[1].getStr)
    let link = anchorHref(cells[1].getStr)
    let parts = model.split('/')
    let org = if parts.len > 1: parts[0] else: ""
    let utmos = findByHeader(cells, headers, "UTMOS")
    var detail = ""
    if classify(utmos) != fcNan: detail = "UTMOS " & $utmos
    rows.add(AudioRow(
      model: model,
      org: org,
      score: er,
      detail: detail,
      license: cleanLicense(stripTags(cell(cells, headers, "License"))),
      size: stripTags(cell(cells, headers, "Size (B)")),
      langs: stripTags(cell(cells, headers, "# languages")),
      orId: matchOpenRouter(index, if parts.len > 1: parts[^1] else: model, org),
      link: link
    ))

  rows.sort(proc(a, b: AudioRow): int = cmp(a.score, b.score))
  var outRows = newJArray()
  for i, r in rows:
    outRows.add(%*{
      "rank": i + 1, "model": r.model, "org": r.org, "score": r.score,
      "detail": r.detail, "license": r.license, "size": r.size,
      "langs": r.langs, "or_id": r.orId, "link": r.link
    })
  %*{
    "id": "tts",
    "title": "Text to speech",
    "metric": "Error rate",
    "metric_short": "ER",
    "better": "lower",
    "kind": "error",
    "source": "Open TTS Leaderboard",
    "source_url": "https://huggingface.co/spaces/hf-audio/open_tts_leaderboard",
    "as_of": "",
    "groups": [{"id": "english", "label": "English", "rows": outRows}]
  }

# --------------------------------------------------------------------------
# Assembly
# --------------------------------------------------------------------------

# Benchmark order, shared with CATEGORIES.md so a task list can lead with
# models that actually have a measured score instead of the cheapest context.
var boardOrder = initTable[string, seq[string]]()

proc rememberOrder(board: JsonNode, task: string) =
  let groups = board["groups"]
  if groups.kind != JArray or groups.len == 0: return
  var group = groups[0]
  for g in groups.elems:
    if g["id"].getStr == "overall": group = g
  var ids: seq[string] = @[]
  for r in group["rows"].elems:
    let id = r["or_id"].getStr
    if id.len > 0 and id notin ids: ids.add(id)
  if ids.len > 0: boardOrder[task] = ids

proc benchmarkOrder*(task: string): seq[string] =
  if boardOrder.hasKey(task): boardOrder[task] else: @[]

proc hydrateOrder() =
  ## Seed the order tables from the last run's file, so a transient upstream
  ## failure (429, timeout) cannot drop CATEGORIES.md back to price order.
  if not fileExists(BenchmarksPath): return
  try:
    let root = parseFile(BenchmarksPath)
    for board in root["boards"].elems:
      rememberOrder(board, board["id"].getStr)
  except CatchableError as exc:
    stderr.writeLine("Warning: could not read existing " & BenchmarksPath & ": " & exc.msg)

proc writeBenchmarks*(models: seq[ModelRow]) =
  let index = buildIndex(models)
  hydrateOrder()
  let c = newClient()
  var boards = newJArray()
  var warnings: seq[string]

  try:
    let rows = fetchLmArena(c, "vision")
    boards.add(%*{
      "id": "vision",
      "title": "Vision & image understanding",
      "metric": "Arena Elo",
      "metric_short": "Elo",
      "better": "higher",
      "kind": "elo",
      "source": "LMArena",
      "source_url": "https://huggingface.co/datasets/lmarena-ai/leaderboard-dataset",
      "as_of": latestDate(rows),
      "groups": buildVisionGroups(rows, index)
    })
  except CatchableError as exc:
    warnings.add("vision: " & exc.msg)

  try:
    boards.add(asrBoard(c, index))
  except CatchableError as exc:
    warnings.add("asr: " & exc.msg)

  try:
    boards.add(ttsBoard(c, index))
  except CatchableError as exc:
    warnings.add("tts: " & exc.msg)

  for w in warnings:
    stderr.writeLine("Warning: benchmark fetch failed — " & w)

  for board in boards.elems:
    rememberOrder(board, board["id"].getStr)

  if boards.len == 0:
    stderr.writeLine("Warning: no benchmark boards fetched; leaving " & BenchmarksPath & " untouched.")
    return

  let root = %*{
    "version": 1,
    "generated_at": getTime().utc.format("yyyy-MM-dd'T'HH:mm:ss'Z'"),
    "boards": boards
  }
  writeFile(BenchmarksPath, pretty(root))
