type JumpListener = (agentId: string) => void;

let pending: string | null = null;
const listeners = new Set<JumpListener>();

/**
 * Opens the successor chat. The chain panel owns navigation, so a jump requested
 * before that panel is mounted waits until it subscribes.
 */
export function requestAgentJump(agentId: string): void {
  if (listeners.size === 0) {
    pending = agentId;
    return;
  }
  pending = null;
  for (const listener of listeners) listener(agentId);
}

export function subscribeAgentJump(listener: JumpListener): () => void {
  listeners.add(listener);
  if (pending) {
    const agentId = pending;
    pending = null;
    listener(agentId);
  }
  return () => {
    listeners.delete(listener);
  };
}
