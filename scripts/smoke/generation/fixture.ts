import { writeFileSync } from 'node:fs';

import { freshAssignmentFixture } from '../../../packages/batch-backend/tests/assignment-v1.test-harness.js';

writeFileSync(process.argv[2]!, JSON.stringify(freshAssignmentFixture()));
