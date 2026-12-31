import type {
  ShadowAgentTurn,
  ShadowAgentTurnInput,
  ShadowApplicationState,
  ShadowTriggerReceipt,
} from '../types'
import { RestTransport } from './transport'

export class ComputeMethods extends RestTransport {
  // ── Application sessions and project agents ──────────────────────────────────

  private applicationRequest<T>(
    secret: string,
    path: string,
    method: string,
    data?: object,
  ): Promise<T> {
    return this.request('/api/cloud/applications/' + path, {
      method,
      body: data ? JSON.stringify(data) : undefined,
      redirect: 'error',
      credentials: 'omit',
      headers: { Authorization: 'Bearer application_' + secret },
    })
  }
  async getApplicationSession(secret: string): Promise<ShadowApplicationState> {
    return this.applicationRequest(secret, 'session', 'GET')
  }
  async disconnectApplication(secret: string): Promise<{ disconnected: true }> {
    return this.applicationRequest(secret, 'session', 'DELETE')
  }
  async sendApplicationTurn(
    secret: string,
    input: ShadowAgentTurnInput,
  ): Promise<{ turn: ShadowAgentTurn; replayed: boolean }> {
    return this.applicationRequest(secret, 'turns', 'POST', input)
  }
  async cancelApplicationTurn(secret: string, turnId: string): Promise<{ turn: ShadowAgentTurn }> {
    return this.applicationRequest(
      secret,
      'turns/' + encodeURIComponent(turnId) + '/cancel',
      'POST',
      {},
    )
  }
  async fireProjectWebhook(
    triggerId: string,
    secret: string,
    eventId: string,
  ): Promise<ShadowTriggerReceipt> {
    return this.request('/api/cloud/events/' + encodeURIComponent(triggerId), {
      method: 'POST',
      body: '{}',
      headers: { Authorization: 'Bearer ' + secret, 'Idempotency-Key': eventId },
    })
  }
}
