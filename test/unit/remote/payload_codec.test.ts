import * as assert from 'assert';
import { PayloadCodec } from '../../../packages/client/src/remote/payload_codec';
import { NacosValidationError } from '../../../packages/client/src/common/errors';

describe('test/unit/remote/payload_codec.test.ts', () => {
  it('throws for an unknown type on encode and decode', () => {
    const codec = new PayloadCodec();
    assert.throws(() => codec.encode({}, 'UnknownType'), NacosValidationError);
    assert.throws(
      () =>
        codec.decode({
          metadata: { type: 'UnknownType', clientIp: '', headers: {} },
          body: { value: Buffer.from('{}'), typeUrl: '' },
        }),
      NacosValidationError,
    );
  });

  it('WIRE-03: registers every request and response the runtime uses', () => {
    const codec = new PayloadCodec();
    const types = [
      // Common
      'ConnectionSetupRequest',
      'ServerCheckRequest',
      'ServerCheckResponse',
      'HealthCheckRequest',
      'HealthCheckResponse',
      'ConnectResetRequest',
      'ConnectResetResponse',
      'SetupAckRequest',
      'SetupAckResponse',
      'ClientDetectionRequest',
      'ClientDetectionResponse',
      'PushAckRequest',
      'ErrorResponse',
      // Naming
      'InstanceRequest',
      'InstanceResponse',
      'ServiceQueryRequest',
      'QueryServiceResponse',
      'SubscribeServiceRequest',
      'SubscribeServiceResponse',
      'ServiceListRequest',
      'ServiceListResponse',
      'NotifySubscriberRequest',
      'NotifySubscriberResponse',
      'PersistentInstanceRequest',
      'BatchInstanceRequest',
      'BatchInstanceResponse',
      // Config
      'ConfigQueryRequest',
      'ConfigQueryResponse',
      'ConfigPublishRequest',
      'ConfigPublishResponse',
      'ConfigRemoveRequest',
      'ConfigRemoveResponse',
      'ConfigBatchListenRequest',
      'ConfigChangeBatchListenResponse',
      'ConfigChangeNotifyRequest',
      'ConfigChangeNotifyResponse',
    ];
    for (const type of types) {
      const payload = codec.encode({ requestId: 'req-1' }, type);
      assert.strictEqual(payload.metadata.type, type);
      assert.strictEqual(codec.decode(payload).type, type);
    }
  });

  it('WIRE-02: keeps healthy and enabled fields that default to false or true', () => {
    const codec = new PayloadCodec();
    const payload = codec.encode(
      {
        requestId: 'req-2',
        instance: {
          ip: '1.1.1.1',
          port: 8848,
          weight: 1,
          healthy: false,
          enabled: true,
          ephemeral: true,
          clusterName: 'DEFAULT',
          serviceName: 'svc',
          metadata: {},
        },
      },
      'InstanceRequest',
    );

    const decoded = codec.decode(payload);
    assert.strictEqual(decoded.body.instance.healthy, false);
    assert.strictEqual(decoded.body.instance.enabled, true);
  });
});
