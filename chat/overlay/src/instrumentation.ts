export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs' && process.env.WEBGFA_CHAT_SECRET) {
    const { startChatJobs } = await import('./server/webgfa-jobs');
    startChatJobs();
  }
}
