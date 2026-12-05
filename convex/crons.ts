import { cronJobs } from "convex/server";

const crons = cronJobs();

// Placeholder scheduled jobs can be wired here (e.g. Slack polling / periodic conflict detection).

export default crons;
