import {
  ChangeMessageVisibilityCommand,
  DeleteMessageCommand
} from '@aws-sdk/client-sqs'

import { observe } from '../common/helpers/observability/observe.js'

// The two things the consumer does to a message it has received. A receive is
// left out on purpose: it is a long poll that waits up to the wait time for a
// message, so every quiet minute would read as a slow call.
const ACKNOWLEDGEMENTS = [
  [DeleteMessageCommand, 'delete'],
  [ChangeMessageVisibilityCommand, 'change_visibility']
]

function operationOf (command) {
  return ACKNOWLEDGEMENTS.find(([Command]) => command instanceof Command)?.[1]
}

/**
 * Wraps the SQS client the commands consumer uses so that deleting a message
 * and changing its visibility are timed as `sqs` calls. These happen outside a
 * handled message, so the logger and metrics client are passed in. Everything
 * else goes straight through.
 * @param {Pick<import('@aws-sdk/client-sqs').SQSClient, 'send'>} client
 * @param {{logger: object, metrics: object}} telemetry
 * @returns {Pick<import('@aws-sdk/client-sqs').SQSClient, 'send'>}
 */
function createObservedSqsClient (client, { logger, metrics }) {
  return {
    send (command, options) {
      const operation = operationOf(command)

      return operation
        ? observe('sqs', operation, () => client.send(command, options), {
          logger,
          metrics
        })
        : client.send(command, options)
    }
  }
}

export {
  createObservedSqsClient
}
