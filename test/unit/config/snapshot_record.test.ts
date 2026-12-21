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
  decodeSnapshotRecord,
  encodeSnapshotRecord,
} from '../../../packages/client/src/config/snapshot_record';

describe('snapshot_record', () => {
  it('CFG-60: round-trips content with encryptedDataKey', () => {
    const raw = encodeSnapshotRecord({ content: 'cipher-text', encryptedDataKey: 'edk-v1' });
    assert.deepStrictEqual(decodeSnapshotRecord(raw), {
      content: 'cipher-text',
      encryptedDataKey: 'edk-v1',
    });
  });
  it('MIG-04: plain, empty, and JSON-looking non-envelope content stay raw', () => {
    assert.deepStrictEqual(decodeSnapshotRecord('plain'), { content: 'plain' });
    assert.deepStrictEqual(decodeSnapshotRecord(''), { content: '' });
    assert.deepStrictEqual(decodeSnapshotRecord('{"v":1,"content":"x"}'), {
      content: '{"v":1,"content":"x"}',
    });
    assert.strictEqual(encodeSnapshotRecord({ content: 'plain' }), 'plain');
    assert.strictEqual(encodeSnapshotRecord({ content: '' }), '');
  });
});
