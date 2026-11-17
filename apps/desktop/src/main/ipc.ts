import { z } from 'zod'
import { idSchema } from '@quart/shared'
import {
  BRIDGE_COMMANDS,
  commandChannel,
  type BridgeCommand,
  type BridgeHandlers,
  type QuartBridge,
} from '../shared/bridge'

/**
 * The exact arguments of each bridge command, as a tuple: a missing, extra, unknown or
 * malformed argument fails. Ids are the API's ids; strings are bounded.
 */
export const bridgeArgs = {
  getView: z.tuple([]),
  // Nothing: the sign-in happens in Clerk's window, never through the timer window.
  signIn: z.tuple([]),
  signOut: z.tuple([]),
  start: z.tuple([idSchema, idSchema.nullable()]),
  stop: z.tuple([]),
  switchTo: z.tuple([idSchema, idSchema.nullable()]),
  resolveIdle: z.tuple([z.enum(['keep', 'discard_continue', 'discard_stop'])]),
  deleteScreenshot: z.tuple([idSchema]),
  setLocale: z.tuple([z.enum(['fr', 'en'])]),
  dismissNotice: z.tuple([z.string().min(1).max(64)]),
  runNoticeAction: z.tuple([z.string().min(1).max(64)]),
  // Only bounded here: the tracker checks the address itself and answers why it refuses one.
  setServerUrl: z.tuple([z.string().max(2048).nullable()]),
  shotThumb: z.tuple([idSchema]),
  openWebDashboard: z.tuple([]),
  windowControl: z.tuple([z.enum(['minimize', 'close'])]),
} satisfies { [C in BridgeCommand]: z.ZodType<Parameters<QuartBridge[C]>> }

/** The renderer sent arguments the command doesn't take. Nothing was run. */
export class BridgeArgError extends Error {
  constructor(readonly command: BridgeCommand) {
    super(`Invalid arguments for ${command}`)
    this.name = 'BridgeArgError'
  }
}

export function parseBridgeArgs<C extends BridgeCommand>(command: C, args: readonly unknown[]): Parameters<QuartBridge[C]> {
  const schema: z.ZodType = bridgeArgs[command]
  const r = schema.safeParse(args)
  if (!r.success) throw new BridgeArgError(command)
  return r.data as Parameters<QuartBridge[C]>
}

/** The part of an invoke event the handlers look at. */
export interface IpcEventLike {
  senderFrame?: { url: string } | null
}

/** `ipcMain` fits. */
export interface IpcMainLike {
  handle(channel: string, listener: (event: IpcEventLike, ...args: unknown[]) => unknown): void
  removeHandler(channel: string): void
}

/**
 * One `ipcMain.handle` per bridge command. Each call is refused unless it comes from the app's
 * own renderer (`isTrustedSender`) and its arguments pass the command's schema; only then is
 * the handler run, with the parsed arguments. Returns a function that removes the handlers.
 */
export function registerIpc(
  ipc: IpcMainLike,
  handlers: BridgeHandlers,
  isTrustedSender: (event: IpcEventLike) => boolean,
): () => void {
  for (const command of BRIDGE_COMMANDS) {
    ipc.handle(commandChannel(command), async (event, ...args) => {
      if (!isTrustedSender(event)) throw new Error(`Refused ${command}: untrusted sender`)
      const parsed = parseBridgeArgs(command, args)
      const fn = handlers[command] as (...a: unknown[]) => unknown
      return fn.apply(handlers, parsed)
    })
  }
  return () => {
    for (const command of BRIDGE_COMMANDS) ipc.removeHandler(commandChannel(command))
  }
}
