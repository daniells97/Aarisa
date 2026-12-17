import { createFileRoute, redirect } from '@tanstack/react-router';
import { z } from 'zod';
import { todayLA, weekStart } from '~/domain/dates';

export const Route = createFileRoute('/_app/hovership/')({
  validateSearch: z.object({ op: z.string().regex(/^[a-z0-9_]{1,40}$/).optional() }),
  beforeLoad: ({ search }) => {
    // Opens on this week (client request, Dec 17 2026), not the last week a report came in.
    const weekId = weekStart(todayLA());
    throw redirect({ to: '/hovership/week/$weekId', params: { weekId }, search: search.op ? { op: search.op } : {} });
  },
});
