import type {
  Connector,
  ConnectorPayload,
} from '../connectors/connector.interface';

// Invocation is shared. Queue retries belong to the webhook worker, never to SCIM writes.
export class ProvisioningService {
  static execute(connector: Connector, request: ConnectorPayload) {
    const { operation } = request;
    if (operation === 'schema.get' && connector.getSchema)
      return connector.getSchema(request);
    if (
      (operation === 'sync.full' || operation === 'sync.incremental') &&
      connector.sync
    )
      return connector.sync(
        request,
        operation === 'sync.full' ? 'full' : 'incremental',
      );
    return connector.execute(request);
  }
}
