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
import { NacosValidationError } from '../common/errors';

const crypto = require('crypto');
const is = require('is-type-of');
const qs = require('querystring');
const iconv = require('iconv-lite');
const urlencode = require('urlencode');

const sep = '&';
const eq = '=';
const REG_VALID_CHAR = /^[a-z0-9A-Z_.\-:]+$/;

/**
 * 获取字符串的 md5 值
 * @param {String} val - 字符串
 * @return {String} md5
 */
export function getMD5String(val: string | null | undefined, encodingFormat = 'utf8'): string {
  if (is.nullOrUndefined(val)) {
    return '';
  }
  const md5 = crypto.createHash('md5');
  // 注意：这里的编码
  md5.update(iconv.encode(val, encodingFormat));
  return md5.digest('hex');
}

export function encodingParams(data: Record<string, unknown>, encodingFormat = 'utf8'): string {
  return qs.stringify(data, sep, eq, {
    encodeURIComponent(str: string): string {
      // nacos 默认 utf8，其他是 gbk
      return urlencode.encode(str, encodingFormat);
    },
  });
}

/**
 * 是否是合法字符
 * @param {String} val - 字符串
 * @return {Boolean} valid or not?
 */
export function isValid(val: string | null | undefined): boolean | '' | null | undefined {
  return val && REG_VALID_CHAR.test(val);
}

// Helper
// --------------------
const INVALID_PARAM_MSG = 'only allow digital, letter and symbols in [ "_", "-", ".", ":" ]';

function validationError(name: string, value: unknown): NacosValidationError {
  return new NacosValidationError(`[${name}] ${INVALID_PARAM_MSG}, but got ${value}`);
}

export function checkParameters(dataIds: string | string[], group: string, datumId?: string): void {
  if (Array.isArray(dataIds)) {
    if (dataIds.length === 0) {
      throw new NacosValidationError('[dataId] dataIds must not be empty');
    }
    const invalidDataIds = dataIds.filter(function (dataId) {
      return !isValid(dataId);
    });
    if (invalidDataIds.length > 0) {
      throw validationError('dataId', invalidDataIds);
    }
  } else if (!dataIds || !isValid(dataIds)) {
    throw validationError('dataId', dataIds);
  }
  if (!group || !isValid(group)) {
    throw validationError('group', group);
  }
  if (datumId && !isValid(datumId)) {
    throw validationError('datumId', datumId);
  }
}

export function transformGBKToUTF8(text: string): string {
  return iconv.decode(iconv.encode(text, 'gbk'), 'utf8');
}
