import { createHandler } from '@learnloop/shared/http';
import { CART_FOLLOWUP_JOB, runCartFollowup } from './jobs/cartFollowup.js';
import { routes } from './routes.js';

export const handler = createHandler({
  service: 'catalog',
  routes,
  jobs: { [CART_FOLLOWUP_JOB]: (now) => runCartFollowup(now) },
});