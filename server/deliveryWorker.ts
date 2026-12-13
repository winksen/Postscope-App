import { recordJob } from './metrics'
import { sweepIncidents } from './deliveryHealth'
import { deliverDue, type Claimed } from './outboxStore'
import { destinationForDelivery } from './integrations'
import { metadataDatabase } from './projectStore'
import { getWebhookPolicy } from './runtimeConfig'
import { sendWebhook, type Lookup, type Transport, type WebhookPolicy } from './webhooks'
import type { DeliveryAttempt } from '../src/lib/outboxPolicy'

/**
 * One pass of delivery: claim what is due, send each event to its destination, record the result. A destination that was
 * removed since the event was queued is a permanent refusal (the event becomes a dead letter with that reason). Paused
 * destinations are skipped by the claim itself. Safe to run on a timer and safe to run twice at once: a lease keeps two
 * passes from taking the same event.
 */
export interface PassOptions {
  now?: () => number
  limit?: number
  lookup?: Lookup
  transport?: Transport
  policy?: WebhookPolicy
}

export async function runDeliveryPass(options: PassOptions = {}) {
  const send = async (event: Claimed): Promise<DeliveryAttempt> => {
    let destination
    try {
      destination = destinationForDelivery(event.projectId, event.destination)
    } catch {
      return { refused: 'the destination no longer exists' }
    }
    return sendWebhook({
      destination,
      event,
      now: options.now,
      lookup: options.lookup,
      transport: options.transport,
      policy: options.policy,
    })
  }
  return deliverDue(metadataDatabase(), send, options.now ?? Date.now, options.limit ?? 20)
}

/** True when the operator has allowed any webhook host, so the timer is worth running. */
export function webhooksConfigured(): boolean {
  const policy = getWebhookPolicy()
  return policy.allowedHosts.length > 0 || policy.internalHosts.length > 0
}

export function startDeliveryWorker(intervalMs = 30_000, onError: (error: unknown) => void = () => undefined): () => void {
  let running = false
  const timer = setInterval(() => {
    if (running || !webhooksConfigured()) return
    running = true
    runDeliveryPass()
      .then(() => {
        recordJob('delivery', 'ok')
        sweepIncidents()
      })
      .catch((error: unknown) => {
        recordJob('delivery', 'failed')
        onError(error)
      })
      .finally(() => {
        running = false
      })
  }, intervalMs)
  timer.unref()
  return () => clearInterval(timer)
}
