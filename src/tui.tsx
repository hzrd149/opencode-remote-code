import type { Context, Definition } from "@opencode/plugin/tui/plugin"
import { createEffect, createSignal, For, onCleanup, Show } from "solid-js"
import { RemoteStatus, type StatusSnapshot } from "./status-rpc.js"
import { createStatusSource, type StatusView } from "./tui-status.js"

type Source = ReturnType<typeof createStatusSource>

function useStatus(source: Source, sessionID: () => string | undefined) {
  const [view, setView] = createSignal<StatusView>()
  createEffect(() => {
    const id = sessionID()
    if (id) onCleanup(source.subscribe(id, next => setView(next)))
    else setView(undefined)
  })
  return view
}

function Sidebar(props: { ctx: Context; source: Source; sessionID: string }) {
  const view = useStatus(props.source, () => props.sessionID)
  const text = () => props.ctx.theme.text
  return (
    <Show when={view()}>
      {(status: () => StatusView) => (
        <box flexDirection="column">
          <text fg={text().base}><b>Remote</b></text>
          <text fg={text().feedback[status().tone].base}>{status().title}</text>
          <For each={status().details}>{line => <text fg={text().muted}>{line}</text>}</For>
          <Show when={status().error}>
            <text fg={text().feedback[status().tone].base}>{status().error}</text>
          </Show>
          <Show when={status().hint}>
            <text fg={text().muted}>{status().hint}</text>
          </Show>
        </box>
      )}
    </Show>
  )
}

function Footer(props: { ctx: Context; source: Source; sessionID: string | undefined }) {
  const view = useStatus(props.source, () => props.sessionID)
  return (
    <Show when={view()}>
      {(status: () => StatusView) => (
        <box flexShrink={0}>
          <text wrapMode="none" fg={props.ctx.theme.text.feedback[status().tone].base}>{status().footer}</text>
        </box>
      )}
    </Show>
  )
}

const plugin: Definition = {
  id: "remote-code",
  setup(ctx) {
    const source = createStatusSource(async (sessionID, signal) => {
      // The plugin runs per location: ask the instance that owns the session.
      const location = ctx.data.session.get(sessionID)?.location ?? ctx.location ?? ctx.data.location.default()
      // JSON Schema RPC results are untyped in the client; the server validates them.
      return await ctx.client.rpc(RemoteStatus).snapshot({ sessionID }, { location, signal }) as StatusSnapshot
    })
    const slots = [
      ctx.ui.slot({ append: "sidebar.content", render: input => <Sidebar ctx={ctx} source={source} sessionID={input.sessionID} /> }),
      ctx.ui.slot({ append: "prompt.footer.status", render: input => <Footer ctx={ctx} source={source} sessionID={input.sessionID} /> }),
    ]
    return () => {
      for (const dispose of slots) dispose()
      source.dispose()
    }
  },
}
export default plugin
