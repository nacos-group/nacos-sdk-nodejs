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

// Matches Java Character.isWhitespace(char) used by Nacos StringUtils.isBlank.
export function isJavaWhitespaceCodeUnit(code: number): boolean {
  return (
    (code >= 0x0009 && code <= 0x000d) ||
    (code >= 0x001c && code <= 0x0020) ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x2006) ||
    (code >= 0x2008 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x205f ||
    code === 0x3000
  );
}

export function isJavaBlank(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    if (!isJavaWhitespaceCodeUnit(value.charCodeAt(i))) {
      return false;
    }
  }
  return true;
}

export function trimJavaWhitespace(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && isJavaWhitespaceCodeUnit(value.charCodeAt(start))) start += 1;
  while (end > start && isJavaWhitespaceCodeUnit(value.charCodeAt(end - 1))) end -= 1;
  return value.slice(start, end);
}
