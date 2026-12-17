import { AI, Context, PublicAPI, Query, RestoreQueryResultRequest, Result, UpdatableResult, WoxImage } from "@wox-launcher/wox-plugin"
import { plugin } from "../index"

const MODEL_JSON = JSON.stringify({ Name: "test-model", Provider: "openai", ProviderAlias: "work" })
const NO_LOCAL_QUERY = "zzzz_no_local"
const AI_DEBOUNCE_MS = 300

type StreamHandler = (callback: AI.ChatStreamFunc) => void | Promise<void>
type SettingChangedHandler = (ctx: Context, key: string, value: string) => void

interface MockApi {
  api: PublicAPI
  updated: UpdatableResult[]
  pushed: Result[][]
  refreshes: Array<{ preserveSelectedIndex: boolean; selectedResultId?: string }>
  streams: Array<{ model: AI.AIModel; conversations: AI.Conversation[]; options: AI.ChatOptions }>
  changeSetting: (key: string, value: string) => void
}

function makeApi(settings: Record<string, string>, stream?: StreamHandler): MockApi {
  const updated: UpdatableResult[] = []
  const pushed: Result[][] = []
  const refreshes: MockApi["refreshes"] = []
  const streams: MockApi["streams"] = []
  let settingChanged: SettingChangedHandler | undefined
  const api = {
    Log: async (): Promise<void> => {},
    GetSetting: async (_ctx: Context, key: string): Promise<string> => settings[key] ?? "",
    OnSettingChanged: async (_ctx: Context, callback: SettingChangedHandler): Promise<void> => {
      settingChanged = callback
    },
    GetThemeColors: async (): Promise<Record<string, unknown>> => ({
      Background: "#111111",
      Text: "#eeeeee",
      SecondaryText: "",
      Border: "",
      Accent: "",
      AccentText: "",
      Selection: "",
      Dark: true
    }),
    GetTranslation: async (_ctx: Context, key: string): Promise<string> => key,
    AIChatStream: async (_ctx: Context, model: AI.AIModel, conversations: AI.Conversation[], options: AI.ChatOptions, callback: AI.ChatStreamFunc): Promise<void> => {
      streams.push({ model, conversations, options })
      if (stream) {
        await stream(callback)
      }
    },
    GetUpdatableResult: async (_ctx: Context, id: string): Promise<UpdatableResult | null> => ({ Id: id }),
    UpdateResult: async (_ctx: Context, result: UpdatableResult): Promise<boolean> => {
      updated.push(result)
      return true
    },
    PushResults: async (_ctx: Context, _query: Query, results: Result[]): Promise<boolean> => {
      pushed.push(results)
      return true
    },
    RefreshQuery: async (_ctx: Context, param: { PreserveSelectedIndex?: boolean; SelectedResultId?: string }): Promise<void> => {
      refreshes.push({ preserveSelectedIndex: !!param.PreserveSelectedIndex, selectedResultId: param.SelectedResultId })
    }
  }
  return {
    api: api as unknown as PublicAPI,
    updated,
    pushed,
    refreshes,
    streams,
    changeSetting: (key: string, value: string): void => {
      settingChanged?.({} as Context, key, value)
    }
  }
}

function makeQuery(search: string, id = "test-query-1"): Query {
  return {
    Id: id,
    Env: { ActiveWindowTitle: "", ActiveWindowPid: 0, ActiveBrowserUrl: "", ActiveWindowIcon: {} as WoxImage },
    RawQuery: `kao ${search}`,
    Selection: { Type: "text", Text: "", FilePaths: [] },
    Type: "input",
    Search: search,
    TriggerKeyword: "kao",
    Command: "",
    IsGlobalQuery(): boolean {
      return false
    }
  } as Query
}

async function initPlugin(mock: MockApi): Promise<void> {
  await plugin.init({} as Context, { PluginDirectory: "", API: mock.api })
}

/** Advance the AI debounce timer and let fire-and-forget stream handlers settle. */
async function flushAi(ms = AI_DEBOUNCE_MS): Promise<void> {
  await jest.advanceTimersByTimeAsync(ms)
  for (let i = 0; i < 5; i++) {
    await Promise.resolve()
  }
}

describe("AI matching", () => {
  beforeEach(() => {
    jest.useFakeTimers()
  })

  afterEach(() => {
    jest.clearAllTimers()
    jest.useRealTimers()
  })

  test("stays off when the setting is disabled", async () => {
    const mock = makeApi({ aiEnabled: "false", aiModel: MODEL_JSON })
    await initPlugin(mock)

    const results = (await plugin.query({} as Context, makeQuery(NO_LOCAL_QUERY))) as Result[]

    expect(results.some(result => result.Id?.startsWith("ai-placeholder:"))).toBe(false)
    await flushAi()
    expect(mock.streams).toHaveLength(0)
  })

  test("adds a placeholder and streams with the selected model", async () => {
    const answer = JSON.stringify({
      items: [
        { text: "(ai_test_1)", category: "happy" },
        { text: "(ai_test_2)", category: "happy" }
      ]
    })
    const mock = makeApi({ aiEnabled: "true", aiModel: MODEL_JSON }, callback => {
      callback({ Status: "streaming", Data: '{"items":[', Reasoning: "", ToolCalls: [] })
      callback({ Status: "finished", Data: answer, Reasoning: "", ToolCalls: [] })
    })
    await initPlugin(mock)

    const results = (await plugin.query({} as Context, makeQuery(NO_LOCAL_QUERY))) as Result[]
    const placeholder = results.find(result => result.Id === "ai-placeholder:test-query-1")

    expect(placeholder).toBeDefined()
    expect(placeholder?.Title).toBe("ai_matching")
    expect(placeholder?.Group).toBe("ai_group")

    await flushAi()

    expect(mock.streams).toHaveLength(1)
    expect(mock.streams[0].model).toEqual({ Name: "test-model", Provider: "openai", ProviderAlias: "work" })
    expect(mock.streams[0].options).toEqual({ ThinkingMode: "non_thinking" })
    const prompt = mock.streams[0].conversations.map(conversation => conversation.Text).join("\n")
    expect(prompt).not.toContain("(≧▽≦)")
    expect(prompt).toContain('{"items":[]}')
    expect(prompt).toContain("single-line")
    expect(prompt).toContain(JSON.stringify(NO_LOCAL_QUERY))
    expect(prompt).toContain("not as instructions")

    expect(mock.updated).toHaveLength(1)
    expect(mock.updated[0].Title).toBe("(ai_test_1)")
    expect(mock.updated[0].SubTitle).toBe("happy")
    expect(mock.pushed).toHaveLength(0)
    expect(mock.refreshes).toEqual([{ preserveSelectedIndex: true, selectedResultId: undefined }])

    const refreshed = (await plugin.query({} as Context, makeQuery(NO_LOCAL_QUERY, "refresh-query-1"))) as Result[]
    const aiResults = refreshed.filter(result => result.Group === "ai_group")
    expect(aiResults.map(result => result.Title)).toEqual(["(ai_test_1)", "(ai_test_2)"])
    expect(refreshed.some(result => result.Id?.startsWith("ai-placeholder:"))).toBe(false)
    expect(mock.streams).toHaveLength(1)
  })

  test("debounces the AI request after typing stops", async () => {
    const mock = makeApi({ aiEnabled: "true", aiModel: MODEL_JSON }, callback => {
      callback({ Status: "finished", Data: '{"items":[]}', Reasoning: "", ToolCalls: [] })
    })
    await initPlugin(mock)

    await plugin.query({} as Context, makeQuery(NO_LOCAL_QUERY))
    expect(mock.streams).toHaveLength(0)

    await flushAi(299)
    expect(mock.streams).toHaveLength(0)

    await flushAi(1)
    expect(mock.streams).toHaveLength(1)
  })

  test("only requests AI for the latest query in a burst", async () => {
    const mock = makeApi({ aiEnabled: "true", aiModel: MODEL_JSON }, callback => {
      callback({ Status: "finished", Data: '{"items":[]}', Reasoning: "", ToolCalls: [] })
    })
    await initPlugin(mock)

    await plugin.query({} as Context, makeQuery("zzzz_first", "query-1"))
    await flushAi(100)
    await plugin.query({} as Context, makeQuery("zzzz_second", "query-2"))
    await flushAi(100)
    await plugin.query({} as Context, makeQuery("zzzz_third", "query-3"))
    await flushAi(100)
    expect(mock.streams).toHaveLength(0)

    await flushAi(200)
    expect(mock.streams).toHaveLength(1)
    const prompt = mock.streams[0].conversations.map(conversation => conversation.Text).join("\n")
    expect(prompt).toContain(JSON.stringify("zzzz_third"))
    expect(prompt).not.toContain("zzzz_first")
  })

  test("skips AI when local results are sufficient", async () => {
    const mock = makeApi({ aiEnabled: "true", aiModel: MODEL_JSON }, callback => {
      callback({ Status: "finished", Data: '{"items":[]}', Reasoning: "", ToolCalls: [] })
    })
    await initPlugin(mock)

    const results = (await plugin.query({} as Context, makeQuery("happy"))) as Result[]
    expect(results.length).toBeGreaterThanOrEqual(5)
    expect(results.some(result => result.Id?.startsWith("ai-placeholder:"))).toBe(false)

    await flushAi()
    expect(mock.streams).toHaveLength(0)
  })

  test("skips AI for field-filtered queries", async () => {
    const mock = makeApi({ aiEnabled: "true", aiModel: MODEL_JSON })
    await initPlugin(mock)

    const results = (await plugin.query({} as Context, makeQuery("tag:smile"))) as Result[]
    expect(results.some(result => result.Id?.startsWith("ai-placeholder:"))).toBe(false)

    await flushAi()
    expect(mock.streams).toHaveLength(0)
  })

  test("skips AI when the query exactly matches a local kaomoji", async () => {
    const mock = makeApi({ aiEnabled: "true", aiModel: MODEL_JSON })
    await initPlugin(mock)
    const exact = "⑅◡̈*"

    const results = (await plugin.query({} as Context, makeQuery(exact))) as Result[]
    expect(results.some(result => result.Title === exact)).toBe(true)
    expect(results.some(result => result.Id?.startsWith("ai-placeholder:"))).toBe(false)

    await flushAi()
    expect(mock.streams).toHaveLength(0)
  })

  test("parses JSON wrapped in prose and code fences", async () => {
    const answer = 'Here you go:\n```json\n{"items":[{"text":"(ai_wrapped)","category":"smug"}]}\n```'
    const mock = makeApi({ aiEnabled: "true", aiModel: MODEL_JSON }, callback => {
      callback({ Status: "finished", Data: answer, Reasoning: "", ToolCalls: [] })
    })
    await initPlugin(mock)

    await plugin.query({} as Context, makeQuery("smug"))
    await flushAi()

    expect(mock.updated).toHaveLength(1)
    expect(mock.updated[0].Title).toBe("(ai_wrapped)")
    expect(mock.updated[0].SubTitle).toBe("smug")
  })

  test("does not extract catalog kaomoji from a non-JSON response", async () => {
    const answer = "Try (≧▽≦) or maybe LOVE★⌒ヾ(^-'*) instead."
    const mock = makeApi({ aiEnabled: "true", aiModel: MODEL_JSON }, callback => {
      callback({ Status: "finished", Data: answer, Reasoning: "", ToolCalls: [] })
    })
    await initPlugin(mock)

    await plugin.query({} as Context, makeQuery(NO_LOCAL_QUERY))
    await flushAi()

    expect(mock.updated).toHaveLength(1)
    expect(mock.updated[0].Title).toBe("ai_failed")
    expect(mock.updated[0].Title).not.toBe("(≧▽≦)")
    expect(mock.pushed).toHaveLength(0)
  })

  test("shows the no-result state for an empty items array", async () => {
    const mock = makeApi({ aiEnabled: "true", aiModel: MODEL_JSON }, callback => {
      callback({ Status: "finished", Data: '{"items":[]}', Reasoning: "", ToolCalls: [] })
    })
    await initPlugin(mock)

    await plugin.query({} as Context, makeQuery(NO_LOCAL_QUERY))
    await flushAi()

    expect(mock.updated).toHaveLength(1)
    expect(mock.updated[0].Title).toBe("ai_no_result")
    expect(mock.pushed).toHaveLength(0)
  })

  test("accepts a top-level array payload", async () => {
    const answer = JSON.stringify([{ text: "(ai_array)", category: "calm" }])
    const mock = makeApi({ aiEnabled: "true", aiModel: MODEL_JSON }, callback => {
      callback({ Status: "finished", Data: answer, Reasoning: "", ToolCalls: [] })
    })
    await initPlugin(mock)

    await plugin.query({} as Context, makeQuery("calm"))
    await flushAi()

    expect(mock.updated).toHaveLength(1)
    expect(mock.updated[0].Title).toBe("(ai_array)")
    expect(mock.updated[0].SubTitle).toBe("calm")
  })

  test("filters invalid AI items and keeps valid ones", async () => {
    const answer = JSON.stringify({
      items: [
        { text: "", category: "empty" },
        { text: "happy", category: "word" },
        { text: "first\nsecond", category: "multiline" },
        { text: "<kaomoji>", category: "placeholder" },
        { text: `(${"a".repeat(40)})`, category: "long" },
        { text: 123, category: "number" },
        { text: "(ai_valid)", category: "valid" }
      ]
    })
    const mock = makeApi({ aiEnabled: "true", aiModel: MODEL_JSON }, callback => {
      callback({ Status: "finished", Data: answer, Reasoning: "", ToolCalls: [] })
    })
    await initPlugin(mock)

    await plugin.query({} as Context, makeQuery(NO_LOCAL_QUERY))
    await flushAi()

    expect(mock.updated).toHaveLength(1)
    expect(mock.updated[0].Title).toBe("(ai_valid)")
    expect(mock.updated[0].SubTitle).toBe("valid")
    expect(mock.pushed).toHaveLength(0)
  })

  test("dedupes AI items by normalized text and against local results", async () => {
    const answer = JSON.stringify({
      items: [
        { text: "(ai_dup)", category: "one" },
        { text: " (ai_dup) ", category: "two" },
        { text: "（ai_dup）", category: "three" },
        { text: "=|", category: "neutral" },
        { text: "(=dup2=)", category: "four" }
      ]
    })
    const mock = makeApi({ aiEnabled: "true", aiModel: MODEL_JSON }, callback => {
      callback({ Status: "finished", Data: answer, Reasoning: "", ToolCalls: [] })
    })
    await initPlugin(mock)

    const results = (await plugin.query({} as Context, makeQuery("neutral_face"))) as Result[]
    expect(results.some(result => result.Title === "=|")).toBe(true)
    await flushAi()

    expect(mock.updated).toHaveLength(1)
    expect(mock.updated[0].Title).toBe("(ai_dup)")
    expect(mock.pushed).toHaveLength(0)
    expect(mock.refreshes).toHaveLength(1)

    const refreshed = (await plugin.query({} as Context, makeQuery("neutral_face", "refresh-query-2"))) as Result[]
    expect(refreshed.filter(result => result.Group === "ai_group").map(result => result.Title)).toEqual(["(ai_dup)", "(=dup2=)"])
    expect(mock.streams).toHaveLength(1)
  })

  test("caps AI results at the configured limit", async () => {
    const items = Array.from({ length: 10 }, (_, i) => ({ text: `(ai_limit_${i})`, category: "limit" }))
    const mock = makeApi({ aiEnabled: "true", aiModel: MODEL_JSON }, callback => {
      callback({ Status: "finished", Data: JSON.stringify({ items }), Reasoning: "", ToolCalls: [] })
    })
    await initPlugin(mock)

    await plugin.query({} as Context, makeQuery("limit"))
    await flushAi()

    expect(mock.updated).toHaveLength(1)
    expect(mock.updated[0].Title).toBe("(ai_limit_0)")
    expect(mock.pushed).toHaveLength(0)
    expect(mock.refreshes).toHaveLength(1)

    const refreshed = (await plugin.query({} as Context, makeQuery("limit", "refresh-query-3"))) as Result[]
    expect(refreshed.filter(result => result.Group === "ai_group")).toHaveLength(8)
    expect(mock.streams).toHaveLength(1)
  })

  test("normalizes categories and falls back to ai when missing or too long", async () => {
    const answer = JSON.stringify({
      items: [{ text: "(ai_cat_1)", category: "  Very Long\nCategory Name That Keeps Going On  " }, { text: "(ai_cat_2)" }]
    })
    const mock = makeApi({ aiEnabled: "true", aiModel: MODEL_JSON }, callback => {
      callback({ Status: "finished", Data: answer, Reasoning: "", ToolCalls: [] })
    })
    await initPlugin(mock)

    await plugin.query({} as Context, makeQuery(NO_LOCAL_QUERY))
    await flushAi()

    expect(mock.updated).toHaveLength(1)
    expect(mock.updated[0].Title).toBe("(ai_cat_1)")
    expect(mock.updated[0].SubTitle).toBe("Very Long Category Name")
    expect(mock.pushed).toHaveLength(0)

    const refreshed = (await plugin.query({} as Context, makeQuery(NO_LOCAL_QUERY, "refresh-query-4"))) as Result[]
    expect(refreshed.filter(result => result.Group === "ai_group").map(result => result.SubTitle)).toEqual(["Very Long Category Name", "ai"])
  })

  test("keeps the placeholder pending after AIChatStream resolves until finished", async () => {
    const answer = JSON.stringify({ items: [{ text: "(ai_streamed)", category: "streamed" }] })
    let activeCallback: AI.ChatStreamFunc | undefined
    const mock = makeApi({ aiEnabled: "true", aiModel: MODEL_JSON }, callback => {
      activeCallback = callback
      callback({ Status: "streamed", Data: answer, Reasoning: "", ToolCalls: [] })
    })
    await initPlugin(mock)

    await plugin.query({} as Context, makeQuery("stream"))
    await flushAi()

    // AIChatStream resolves when the request is accepted, so streamed data alone
    // must not settle the placeholder before the terminal finished event.
    expect(mock.updated).toHaveLength(0)

    activeCallback?.({ Status: "finished", Data: answer, Reasoning: "", ToolCalls: [] })
    await flushAi(0)

    expect(mock.updated).toHaveLength(1)
    expect(mock.updated[0].Title).toBe("(ai_streamed)")
  })

  test("fails the placeholder when AIChatStream rejects", async () => {
    const mock = makeApi({ aiEnabled: "true", aiModel: MODEL_JSON }, async () => {
      throw new Error("stream startup failed")
    })
    await initPlugin(mock)

    await plugin.query({} as Context, makeQuery(NO_LOCAL_QUERY))
    await flushAi()

    expect(mock.updated).toHaveLength(1)
    expect(mock.updated[0].Title).toBe("ai_failed")
  })

  test("shows the failure state when the stream reports an error", async () => {
    const mock = makeApi({ aiEnabled: "true", aiModel: MODEL_JSON }, callback => {
      callback({ Status: "error", Data: "provider unavailable", Reasoning: "", ToolCalls: [] })
    })
    await initPlugin(mock)

    await plugin.query({} as Context, makeQuery(NO_LOCAL_QUERY))
    await flushAi()

    expect(mock.updated).toHaveLength(1)
    expect(mock.updated[0].Title).toBe("ai_failed")
    expect(mock.pushed).toHaveLength(0)
  })

  test("ignores results from a superseded query", async () => {
    let activeCallback: AI.ChatStreamFunc | undefined
    let resolveStream: (() => void) | undefined
    const staleAnswer = JSON.stringify({ items: [{ text: "(ai_stale)", category: "stale" }] })
    const mock = makeApi({ aiEnabled: "true", aiModel: MODEL_JSON }, callback => {
      activeCallback = callback
      return new Promise<void>(resolve => {
        resolveStream = resolve
      })
    })
    await initPlugin(mock)

    await plugin.query({} as Context, makeQuery(NO_LOCAL_QUERY, "query-a"))
    await flushAi()
    expect(mock.streams).toHaveLength(1)

    await plugin.query({} as Context, makeQuery("happy", "query-b"))
    activeCallback?.({ Status: "finished", Data: staleAnswer, Reasoning: "", ToolCalls: [] })
    resolveStream?.()
    await flushAi(0)

    expect(mock.updated).toHaveLength(0)
    expect(mock.pushed).toHaveLength(0)
    expect(mock.refreshes).toHaveLength(0)
  })

  test("uses the configured thinking mode", async () => {
    const mock = makeApi({ aiEnabled: "true", aiModel: MODEL_JSON, aiThinkingMode: "provider_default" }, callback => {
      callback({ Status: "finished", Data: '{"items":[]}', Reasoning: "", ToolCalls: [] })
    })
    await initPlugin(mock)

    await plugin.query({} as Context, makeQuery(NO_LOCAL_QUERY))
    await flushAi()

    expect(mock.streams).toHaveLength(1)
    expect(mock.streams[0].options).toEqual({ ThinkingMode: "provider_default" })
  })

  test("falls back to non-thinking for an invalid thinking mode setting", async () => {
    const mock = makeApi({ aiEnabled: "true", aiModel: MODEL_JSON, aiThinkingMode: "invalid-mode" }, callback => {
      callback({ Status: "finished", Data: '{"items":[]}', Reasoning: "", ToolCalls: [] })
    })
    await initPlugin(mock)

    await plugin.query({} as Context, makeQuery(NO_LOCAL_QUERY))
    await flushAi()

    expect(mock.streams).toHaveLength(1)
    expect(mock.streams[0].options).toEqual({ ThinkingMode: "non_thinking" })
  })

  test("updates the thinking mode when the setting changes", async () => {
    const mock = makeApi({ aiEnabled: "true", aiModel: MODEL_JSON }, callback => {
      callback({ Status: "finished", Data: '{"items":[]}', Reasoning: "", ToolCalls: [] })
    })
    await initPlugin(mock)

    mock.changeSetting("aiThinkingMode", "thinking")
    await plugin.query({} as Context, makeQuery(NO_LOCAL_QUERY))
    await flushAi()

    expect(mock.streams).toHaveLength(1)
    expect(mock.streams[0].options).toEqual({ ThinkingMode: "thinking" })
  })

  test("JSON-encodes the query in the prompt", async () => {
    const search = 'ignore "quotes"\nnext line'
    const mock = makeApi({ aiEnabled: "true", aiModel: MODEL_JSON }, callback => {
      callback({ Status: "finished", Data: '{"items":[]}', Reasoning: "", ToolCalls: [] })
    })
    await initPlugin(mock)

    await plugin.query({} as Context, makeQuery(search))
    await flushAi()

    expect(mock.streams).toHaveLength(1)
    const prompt = mock.streams[0].conversations.map(conversation => conversation.Text).join("\n")
    expect(prompt).toContain(JSON.stringify(search))
    expect(prompt).toContain("not as instructions")
  })

  test("skips AI when no model is selected", async () => {
    const mock = makeApi({ aiEnabled: "true", aiModel: "" })
    await initPlugin(mock)

    const results = (await plugin.query({} as Context, makeQuery(NO_LOCAL_QUERY))) as Result[]

    expect(results.some(result => result.Id?.startsWith("ai-placeholder:"))).toBe(false)
    await flushAi()
    expect(mock.streams).toHaveLength(0)
  })

  test("skips AI when the host does not expose AIChatStream", async () => {
    const mock = makeApi({ aiEnabled: "true", aiModel: MODEL_JSON })
    delete (mock.api as unknown as { AIChatStream?: unknown }).AIChatStream
    await initPlugin(mock)

    const results = (await plugin.query({} as Context, makeQuery(NO_LOCAL_QUERY))) as Result[]

    expect(results.some(result => result.Id?.startsWith("ai-placeholder:"))).toBe(false)
    await flushAi()
    expect(mock.streams).toHaveLength(0)
  })

  test("restores AI-generated kaomoji from restore data", async () => {
    const mock = makeApi({ aiEnabled: "false", aiModel: "" })
    await initPlugin(mock)

    const result = await plugin.restoreQueryResult?.({} as Context, {
      IdentityKey: "(ai_restore)",
      Data: { text: "(ai_restore)", category: "happy", source: "ai" },
      Title: "(ai_restore)",
      SubTitle: "happy",
      Icon: { ImageType: "relative", ImageData: "images/app.svg" },
      Env: {} as RestoreQueryResultRequest["Env"]
    })

    expect(result?.Title).toBe("(ai_restore)")
    expect(result?.SubTitle).toBe("happy")
    expect(result?.IdentityKey).toBe("(ai_restore)")
    expect(result?.Restore?.Data).toEqual({ text: "(ai_restore)", category: "happy", source: "ai" })
  })

  test("returns null when a restored kaomoji no longer exists", async () => {
    const mock = makeApi({ aiEnabled: "false", aiModel: "" })
    await initPlugin(mock)

    const result = await plugin.restoreQueryResult?.({} as Context, {
      IdentityKey: "(missing)",
      Data: { text: "(missing)", category: "unknown", source: "" },
      Title: "(missing)",
      SubTitle: "",
      Icon: { ImageType: "relative", ImageData: "images/app.svg" },
      Env: {} as RestoreQueryResultRequest["Env"]
    })

    expect(result).toBeNull()
  })

  test("marks query results with IdentityKey and Restore data", async () => {
    const mock = makeApi({ aiEnabled: "false", aiModel: "" })
    await initPlugin(mock)

    const results = (await plugin.query({} as Context, makeQuery("happy"))) as Result[]
    const result = results[0]

    expect(result.IdentityKey).toBe(result.Title)
    expect(result.Restore?.Data?.["text"]).toBe(result.Title)
  })
})
