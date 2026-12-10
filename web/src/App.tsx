import { useRoute, parseRoute } from './lib/router';
import { ToastHost } from './components/kit';
import TouchApp from './touch/TouchApp';
import StaffApp from './staff/StaffApp';

export default function App() {
  const route = useRoute();
  const { path } = parseRoute(route);
  return (
    <>
      {path === '/staff' ? <StaffApp /> : <TouchApp routePath={path} />}
      <ToastHost />
    </>
  );
}
