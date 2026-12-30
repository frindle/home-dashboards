// POST /api/calendar-inbox/ping: the mail worker says a mail has just arrived. No body. See lib/calendarInbox.ts.
import { handlePing } from '@/lib/calendarInbox';

export const dynamic = 'force-dynamic';

export async function POST(req: Request) {
  return handlePing(req, process.env.CAL_INBOX_TOKEN);
}
