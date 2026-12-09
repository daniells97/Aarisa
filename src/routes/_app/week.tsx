import { createFileRoute } from '@tanstack/react-router';
import { getOverview } from '~/server/overview-fns';
import { Overview } from '~/ui/Overview';
import { hourInLA, overviewSearch } from './index';

// "This week" tab on the phone: the same overview (spec 6.2).
export const Route = createFileRoute('/_app/week')({
  validateSearch: overviewSearch,
  loaderDeps: ({ search: s }) => ({ week: s.week, month: s.month, from: s.from, to: s.to }),
  loader: async ({ deps }) => ({ data: await getOverview({ data: deps }), hourLA: hourInLA() }),
  component: () => {
    const { data, hourLA } = Route.useLoaderData();
    const { user } = Route.useRouteContext();
    return <Overview data={data} userName={user.name} hourLA={hourLA} weekPath="/week" />;
  },
});
