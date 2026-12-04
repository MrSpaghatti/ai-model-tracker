import std/[httpclient, os]

const
  OpenRouterModelsUrl = "https://openrouter.ai/api/v1/models"
  RegistryPath* = "data/registry.json"

proc fetchRegistryJson*(): string =
  ## Plain std/httpclient rather than a third-party client: it honours the
  ## system CA store, so the generator runs on any host with `-d:ssl` without
  ## shipping a certificate bundle of its own.
  var client = newHttpClient(headers = newHttpHeaders({
    "Accept": "application/json",
    "HTTP-Referer": "https://github.com/MrSpaghatti/ai-model-tracker",
    "X-Title": "ai-model-tracker"
  }), timeout = 60_000)
  try:
    result = client.getContent(OpenRouterModelsUrl)
  except CatchableError as exc:
    raise newException(CatchableError, "Unable to fetch OpenRouter model registry: " & exc.msg)
  finally:
    client.close()

proc writeRawRegistry*(rawJson: string) =
  try:
    createDir(parentDir(RegistryPath))
    writeFile(RegistryPath, rawJson)
  except CatchableError as exc:
    raise newException(CatchableError, "Unable to write raw registry JSON: " & exc.msg)
