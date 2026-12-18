/**
 * Licensed to the Apache Software Foundation (ASF) under one or more
 * contributor license agreements.  See the NOTICE file distributed with
 * this work for additional information regarding copyright ownership.
 * The ASF licenses this file to You under the Apache License, Version 2.0
 * (the "License"); you may not use this file except in compliance with
 * the License.  You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import * as assert from 'assert';
import {
  buildBatchRequest,
  buildInstanceRequest,
  buildPersistentRequest,
  buildSubscribeRequest,
} from '../../packages/client/src/naming/request_builder';
import { GrpcNamingProxy } from '../../packages/client/src/naming/grpc_proxy';
import { Instance } from '../../packages/client/src/naming/instance';
import { PayloadCodec } from '../../packages/client/src/remote/payload_codec';
import { ControlledNamingTransport } from '../support/naming_controlled_transport';

const logger = { info() {}, debug() {}, warn() {}, error() {} };

function instance(ip: string, options: Record<string, unknown> = {}): Instance {
  return new Instance(Object.assign({ ip, port: 8848 }, options));
}

describe('test/contract/naming_payloads.test.ts', () => {
  it('[WIRE-03] encodes a fixed InstanceRequest vector', () => {
    const request = buildInstanceRequest(
      'registerInstance',
      'public',
      'unit.wire',
      'DEFAULT_GROUP',
      instance('10.0.0.1'),
    );
    assert.strictEqual(
      JSON.stringify(request),
      '{"namespace":"public","serviceName":"unit.wire","groupName":"DEFAULT_GROUP",' +
        '"type":"registerInstance","instance":{"instanceId":"","ip":"10.0.0.1","port":8848,' +
        '"weight":1,"healthy":true,"enabled":true,"ephemeral":true,"clusterName":"DEFAULT",' +
        '"serviceName":"","metadata":{}}}',
    );
    assert.deepStrictEqual(JSON.parse(JSON.stringify(request)), request);
  });

  it('[WIRE-03] encodes a fixed BatchInstanceRequest vector with the plain service name', () => {
    const request = buildBatchRequest('public', 'unit.wire', 'DEFAULT_GROUP', [
      instance('10.0.0.1', { serviceName: 'unit.wire', metadata: { zone: 'a' } }),
      instance('10.0.0.2', { clusterName: 'B' }),
    ]);
    assert.strictEqual(request.type, 'batchRegisterInstance');
    assert.strictEqual(request.serviceName, 'unit.wire');
    assert.deepStrictEqual(
      request.instances.map((item) => ({
        ip: item.ip,
        serviceName: item.serviceName,
        clusterName: item.clusterName,
        metadata: item.metadata,
      })),
      [
        {
          ip: '10.0.0.1',
          serviceName: 'unit.wire',
          clusterName: 'DEFAULT',
          metadata: { zone: 'a' },
        },
        { ip: '10.0.0.2', serviceName: '', clusterName: 'B', metadata: {} },
      ],
    );
    assert.deepStrictEqual(JSON.parse(JSON.stringify(request)), request);
  });

  it('[WIRE-03][B1] keeps the batch instances field on the wire, including an empty list', () => {
    const codec = new PayloadCodec();
    const filled = codec.encode(
      buildBatchRequest('public', 'unit.wire', 'DEFAULT_GROUP', [
        instance('10.0.0.1'),
        instance('10.0.0.2'),
      ]),
      'BatchInstanceRequest',
    );
    const filledJson = JSON.parse(filled.body.value.toString('utf8'));
    assert.strictEqual(filledJson.type, 'batchRegisterInstance');
    assert.deepStrictEqual(
      filledJson.instances.map((item: any) => item.ip),
      ['10.0.0.1', '10.0.0.2'],
    );

    const empty = codec.encode(
      buildBatchRequest('public', 'unit.wire', 'DEFAULT_GROUP', []),
      'BatchInstanceRequest',
    );
    const emptyJson = JSON.parse(empty.body.value.toString('utf8'));
    assert.ok(
      Object.prototype.hasOwnProperty.call(emptyJson, 'instances'),
      'ts-proto must not drop the empty array',
    );
    assert.deepStrictEqual(emptyJson.instances, []);
  });

  it('[WIRE-03] always marks a PersistentInstanceRequest instance as non-ephemeral', () => {
    const request = buildPersistentRequest(
      'registerInstance',
      'public',
      'unit.wire',
      'DEFAULT_GROUP',
      instance('10.0.0.9'),
    );
    assert.strictEqual(request.type, 'registerInstance');
    assert.strictEqual(request.instance.ephemeral, false);
    const deregister = buildPersistentRequest(
      'deregisterInstance',
      'public',
      'unit.wire',
      'DEFAULT_GROUP',
      instance('10.0.0.9'),
    );
    assert.strictEqual(deregister.type, 'deregisterInstance');
    assert.strictEqual(deregister.instance.ephemeral, false);
  });

  it('[WIRE-03] subscribes for all clusters with the plain service name', () => {
    assert.strictEqual(
      JSON.stringify(buildSubscribeRequest('subscribe', 'public', 'unit.wire', 'DEFAULT_GROUP')),
      '{"namespace":"public","serviceName":"unit.wire","groupName":"DEFAULT_GROUP",' +
        '"clusters":"","subscribe":true}',
    );
    const unsubscribe = buildSubscribeRequest(
      'unsubscribe',
      'public',
      'unit.wire',
      'DEFAULT_GROUP',
    );
    assert.strictEqual(unsubscribe.subscribe, false);
    assert.strictEqual(unsubscribe.clusters, '');
  });

  for (const type of [
    'NotifySubscriberRequest',
    'SubscribeServiceResponse',
    'QueryServiceResponse',
  ]) {
    for (const [label, fields] of [
      ['absent', {}],
      ['null', { hosts: null }],
      ['object', { hosts: {} }],
      ['string', { hosts: 'invalid' }],
      ['number', { hosts: 0 }],
      ['boolean', { hosts: false }],
      ['empty array', { hosts: [] }],
    ] as const) {
      it(`[NAM-30][WIRE-03] preserves ${label} hosts in raw ${type}`, () => {
        const serviceInfo = { name: 'unit.wire', groupName: 'GROUP_A', ...fields };
        const codec = new PayloadCodec();
        const decoded = codec.decode({
          metadata: { type, clientIp: '', headers: {} },
          body: {
            value: Buffer.from(
              JSON.stringify({ requestId: 'raw-1', resultCode: 200, serviceInfo }),
            ),
            typeUrl: '',
          },
        });
        assert.strictEqual(decoded.type, type);
        assert.strictEqual(decoded.body.requestId, 'raw-1');
        assert.strictEqual(decoded.body.serviceInfo.name, 'unit.wire');
        assert.strictEqual(decoded.body.serviceInfo.groupName, 'GROUP_A');
        assert.strictEqual(
          Object.prototype.hasOwnProperty.call(decoded.body.serviceInfo, 'hosts'),
          Object.prototype.hasOwnProperty.call(serviceInfo, 'hosts'),
        );
        assert.deepStrictEqual(decoded.body.serviceInfo.hosts, (serviceInfo as any).hosts);
      });
    }
  }

  it('[WIRE-03] leaves raw Config message decoding unchanged', () => {
    const codec = new PayloadCodec();
    const decoded = codec.decode({
      metadata: { type: 'ConfigChangeNotifyRequest', clientIp: '', headers: {} },
      body: {
        value: Buffer.from('{"requestId":"cfg-1","dataId":"unit.config","group":"DEFAULT_GROUP"}'),
        typeUrl: '',
      },
    });
    assert.strictEqual(decoded.body.requestId, 'cfg-1');
    assert.strictEqual(decoded.body.dataId, 'unit.config');
    assert.strictEqual(decoded.body.group, 'DEFAULT_GROUP');
    assert.strictEqual(decoded.body.tenant, '');
    assert.strictEqual(decoded.body.serviceInfo, undefined);
  });

  it('[NAM-66] encodes the NotifySubscriberResponse with the request ID', () => {
    const transport = new ControlledNamingTransport();
    const proxy = new GrpcNamingProxy({ transportClient: transport, logger });
    const seen: any[] = [];
    proxy.registerPushHandler((view) => seen.push(view));

    const ack = transport.push({
      requestId: 'req-1',
      serviceInfo: { name: 'unit.wire', groupName: 'GROUP_A', hosts: [] },
    });
    assert.deepStrictEqual(ack, {
      __type: 'NotifySubscriberResponse',
      requestId: 'req-1',
      resultCode: 200,
      message: 'success',
    });
    assert.strictEqual(seen[0].name, 'GROUP_A@@unit.wire');
    assert.strictEqual(seen[0].clusters, '');
  });

  it('[NAM-69] encodes an ErrorResponse for an undecodable push', () => {
    const transport = new ControlledNamingTransport();
    const proxy = new GrpcNamingProxy({ transportClient: transport, logger });
    proxy.registerPushHandler(() => {});
    proxy.on('error', () => {});

    assert.deepStrictEqual(transport.push({ requestId: 'req-2' }), {
      __type: 'ErrorResponse',
      requestId: 'req-2',
      resultCode: 500,
      errorCode: 500,
      message: 'NotifySubscriberRequest could not be decoded',
    });
  });
});
