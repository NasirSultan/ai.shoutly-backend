/**
 * Local runs against a shared database: DISABLE_BACKGROUND_JOBS=true stops the
 * scheduled jobs (publishing, emails, cleanup) and the publish worker, so a
 * laptop never publishes posts or emails real users. Never set it in production.
 */
export const backgroundJobsDisabled = () => process.env.DISABLE_BACKGROUND_JOBS === 'true'
