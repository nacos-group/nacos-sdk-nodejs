/*
 * Copyright 1999-2026 Alibaba Group Holding Ltd.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *      http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import * as assert from 'assert';
import { ServerListManager } from '../../../packages/client/src/config/server_list_mgr';
import { createDefaultConfiguration } from '../../support/config';

describe('CON-27: HTTP config serverAddr list parsing', () => {
  it('splits serverAddr on commas and semicolons and trims entries', () => {
    const configuration = createDefaultConfiguration({
      serverAddr: ' a:8848 ; b:8848 ,, c:8848; ',
      namespace: '',
    });
    const serverMgr = new ServerListManager({ configuration });
    try {
      assert.deepStrictEqual(serverMgr.getServerInCache()?.hosts, ['a:8848', 'b:8848', 'c:8848']);
    } finally {
      serverMgr.close();
    }
  });

  it('splits array entries and trims each entry', () => {
    const configuration = createDefaultConfiguration({
      serverAddr: [' d:8848;e:8848 ', ' f:8848 ', ''],
      namespace: '',
    });
    const serverMgr = new ServerListManager({ configuration });
    try {
      assert.deepStrictEqual(serverMgr.getServerInCache()?.hosts, ['d:8848', 'e:8848', 'f:8848']);
    } finally {
      serverMgr.close();
    }
  });

  it('keeps a single serverAddr address intact after trimming', () => {
    const configuration = createDefaultConfiguration({
      serverAddr: ' a:8848 ',
      namespace: '',
    });
    const serverMgr = new ServerListManager({ configuration });
    try {
      assert.deepStrictEqual(serverMgr.getServerInCache()?.hosts, ['a:8848']);
    } finally {
      serverMgr.close();
    }
  });
});
