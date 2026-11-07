import { redirect } from 'next/navigation';
import { getWebViewer } from '@/server/web-session';

export default async function Home() {
  redirect((await getWebViewer()) ? '/today' : '/login');
}
