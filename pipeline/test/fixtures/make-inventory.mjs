// Copyright (c) 2026 Waylit
// SPDX-License-Identifier: MIT
//
// Build a Sphinx objects.inv (version 2) from inventory lines, for tests.

import { deflateSync } from 'node:zlib';

export const makeInventory = (lines, { project = 'demo', version = '2.4' } = {}) => Buffer.concat([
  Buffer.from(`# Sphinx inventory version 2\n# Project: ${project}\n# Version: ${version}\n# The remainder of this file is compressed using zlib.\n`),
  deflateSync(Buffer.from(lines.join('\n') + '\n')),
]);
