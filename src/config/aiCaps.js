// aiCaps.js — how many AI model calls one workspace may make in one Lagos day, per kind.
//
// Pure data. services/aiUsage.js counts the calls in the database (re_ai_usage,
// migrations/124), so the allowance holds across every process and survives a restart;
// the in-memory rate limiters in front of some routes stay as burst guards only.
//
// Every caller below already has a rule-based answer for "no OPENAI_API_KEY". A workspace
// that has used its allowance gets that same answer until the Lagos day turns: nothing
// breaks, it is simply not sent to the model. So a workspace's worst day costs at most the
// sum of these calls, whatever it, a buyer on WhatsApp or a forger does.
//
// The numbers are estimates of a busy real day with room to spare, not measurements.
// Raise one when a real workspace reaches it on an ordinary day.

const AI_DAILY_CAPS = Object.freeze({
  assistant: 50,            // Archta Intelligence questions (routes/ai.js keeps its own 50/day burst guard)
  brief: 30,                // the daily brief: the 07:00 run and "Generate"
  plan_recommendation: 60,  // the payment-plan suggestion when a reservation is made
  project_summary: 30,      // a completed project's summary, generated or regenerated
  forecast: 20,             // the owner's AI sales forecast on Reports
  market_intel: 5,          // the weekly market-intelligence report
  // (The Sales Velocity narration is not here: it already has its own stored daily limit,
  // config/salesVelocity.js NARRATION_DAILY_LIMIT, counted in re_velocity_narrations.)
  sentiment: 300,          // reading the tone of a buyer's inbound message
  whatsapp_intent: 300,     // reading what a buyer's WhatsApp message asks for
});

const AI_USAGE_KINDS = Object.freeze(Object.keys(AI_DAILY_CAPS));

module.exports = { AI_DAILY_CAPS, AI_USAGE_KINDS };
