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

  it('round-trips every PR2 message type', () => {
    const codec = new PayloadCodec();
    const types = [
      'PersistentInstanceRequest',
      'BatchInstanceRequest',
      'InstanceResponse',
      'NotifySubscriberResponse',
      'SetupAckRequest',
    ];
    for (const type of types) {
      const payload = codec.encode({ requestId: 'req-1' }, type);
      assert.strictEqual(payload.metadata.type, type);
      assert.strictEqual(codec.decode(payload).type, type);
    }
  });
});
