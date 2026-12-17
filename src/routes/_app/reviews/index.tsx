import { createFileRoute, redirect } from '@tanstack/react-router';
import { getDefaultReview } from '~/server/tforce-fns';

/** Reports and weekly check opens on the first client's latest week; each client is a tab from there. */
export const Route = createFileRoute('/_app/reviews/')({
  beforeLoad: async () => {
    const d = await getDefaultReview();
    if (!d) throw redirect({ to: '/' });
    const search = (d.op ? { op: d.op } : {}) as never;
    if (d.kind === 'daily_list') throw redirect({ to: '/tforce/week/$weekId', params: { weekId: d.weekId }, search });
    throw redirect({ to: '/hovership/week/$weekId', params: { weekId: d.weekId }, search });
  },
});
