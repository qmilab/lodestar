/** An MCP transport error as recorded text. Bounded, because the peer can influence it. */
export const transportErrorText = (error: Error): string => error.message.slice(0, 500)
