// Run with: node --test tests/
const test = require("node:test");
const assert = require("node:assert/strict");
const E = require("../js/engine.js");

const team = (name, n = 11) => ({ name, short: name.slice(0, 3).toUpperCase(), players: Array.from({ length: n }, (_, i) => `${name} ${i + 1}`) });
const match = (rules = {}) => ({ teams: [team("Tigers"), team("Lions")], battingFirst: 0, rules: Object.assign({ oversPerSide: 2, maxOversPerBowler: 1 }, rules) });
const ball = (runs, extra, wicket) => ({ t: "ball", runs, extra, wicket });
const start = [{ t: "openers", striker: 0, nonStriker: 1, bowler: 0 }];

test("runs, strike rotation and end of over", () => {
  const s = E.replay(match(), [...start, ball(1), ball(4), ball(0), ball(2), ball(6), ball(3)]);
  const inn = s.innings[0];
  assert.equal(inn.runs, 16);
  assert.equal(inn.legalBalls, 6);
  assert.equal(inn.batters[1].runs, 15); // player 2 faced 4, 0, 2, 6, 3
  // 3 off the last ball swaps, then the over ends and swaps back.
  assert.equal(inn.striker, 1);
  assert.equal(inn.bowler, null);
  assert.equal(s.next, "bowler");
});

test("wides and no-balls don't count as balls; byes go to extras", () => {
  const s = E.replay(match(), [...start, ball(0, "wd"), ball(2, "wd"), ball(4, "nb"), ball(1, "lb"), ball(2, "b")]);
  const inn = s.innings[0];
  assert.equal(inn.runs, 1 + 3 + 5 + 1 + 2);
  assert.equal(inn.legalBalls, 2);
  assert.deepEqual(inn.extras, { wd: 4, nb: 1, b: 2, lb: 1, p: 0 });
  assert.equal(inn.batters[0].runs, 4); // the four off the no-ball
  assert.equal(inn.bowlers[0].runs, 1 + 3 + 5); // byes and leg byes aren't charged to the bowler
  assert.equal(inn.overs[0].map((b) => b.label).join(" "), "wd 3wd 4nb 1lb 2b");
});

test("byes and leg byes off a no-ball go to extras, not the batter or the bowler", () => {
  const nbBye = (runs, bye, wicket) => ({ t: "ball", runs, extra: "nb", bye, wicket });
  const s = E.replay(match(), [...start, nbBye(2, "b"), nbBye(1, "lb"), nbBye(4, "b"), ball(1)]);
  const inn = s.innings[0];
  assert.equal(inn.runs, 3 + 2 + 5 + 1);
  assert.deepEqual(inn.extras, { wd: 0, nb: 3, b: 6, lb: 1, p: 0 });
  const striker0 = inn.batters.find((b) => b.player === 0), striker1 = inn.batters.find((b) => b.player === 1);
  assert.equal(striker0.runs + striker1.runs, 1); // only the single off the bat
  assert.equal(striker0.fours, 0); // four byes are not a boundary hit
  assert.equal(striker0.balls + striker1.balls, 4); // the batter still faced each no-ball
  assert.equal(inn.bowlers[0].runs, 3 + 1); // the three no-balls and the single
  assert.equal(inn.bowlers[0].nb, 3);
  assert.equal(inn.legalBalls, 1);
  assert.equal(inn.freeHit, false);
  assert.equal(inn.overs[0].map((b) => b.label).join(" "), "nb+2b nb+1lb nb+4b 1");
  assert.equal(inn.overs[0][0].hit, 0);
  assert.equal(inn.overs[0][0].charged, 1);
  // Odd byes still swap the batters: 2b (no swap), 1lb (swap), 4b (no swap), 1 (swap).
  assert.equal(inn.striker, 0);
  // Run out on a no-ball while running byes.
  const r = E.replay(match(), [...start, nbBye(1, "b", { kind: "runout", player: 0 })]).innings[0];
  assert.deepEqual(r.extras, { wd: 0, nb: 1, b: 1, lb: 0, p: 0 });
  assert.equal(r.wickets, 1);
  assert.equal(r.bowlers[0].wickets, 0);
});

test("runs off a wide are all wides and charged to the bowler", () => {
  const inn = E.replay(match(), [...start, ball(2, "wd"), ball(4, "wd")]).innings[0];
  assert.deepEqual(inn.extras, { wd: 8, nb: 0, b: 0, lb: 0, p: 0 });
  assert.equal(inn.bowlers[0].runs, 8);
  assert.equal(inn.batters[0].runs + inn.batters[1].runs, 0);
});

test("free hit follows a no-ball", () => {
  let s = E.replay(match(), [...start, ball(0, "nb")]);
  assert.equal(s.innings[0].freeHit, true);
  s = E.replay(match(), [...start, ball(0, "nb"), ball(0, "wd")]);
  assert.equal(s.innings[0].freeHit, true);
  s = E.replay(match(), [...start, ball(0, "nb"), ball(1)]);
  assert.equal(s.innings[0].freeHit, false);
});

test("wickets: bowler credit, run out of the non-striker, new batter fills the gap", () => {
  const ev = [...start, ball(0, null, { kind: "bowled" })];
  let s = E.replay(match(), ev);
  assert.equal(s.next, "batter");
  assert.equal(s.innings[0].bowlers[0].wickets, 1);
  ev.push({ t: "batter", player: 2 }, ball(1, null, { kind: "runout", player: 2, fielder: 5 }));
  s = E.replay(match(), ev);
  const inn = s.innings[0];
  assert.equal(inn.wickets, 2);
  assert.equal(inn.bowlers[0].wickets, 1); // run out isn't the bowler's
  assert.equal(inn.runs, 1);
  assert.deepEqual(E.availableBatters(match(), s), [3, 4, 5, 6, 7, 8, 9, 10]);
  assert.equal(E.dismissalText(match(), inn, inn.batters[2].out), "run out (Lions 6)");
});

test("undo is just dropping the last event", () => {
  const ev = [...start, ball(4), ball(6)];
  assert.equal(E.replay(match(), ev).innings[0].runs, 10);
  assert.equal(E.replay(match(), ev.slice(0, -1)).innings[0].runs, 4);
});

test("fixing an old ball changes every total", () => {
  const ev = [...start, ball(4), ball(1), ball(0)];
  ev[1] = ball(6); // scorer pressed 4 but it was a six
  const inn = E.replay(match(), ev).innings[0];
  assert.equal(inn.runs, 7);
  assert.equal(inn.batters[0].sixes, 1);
  assert.equal(inn.batters[0].fours, 0);
});

test("chase: target reached ends the match with balls left", () => {
  const m = match();
  const ev = [...start];
  for (const r of [1, 1, 1, 1, 1, 1]) ev.push(ball(r));
  ev.push({ t: "bowler", bowler: 1 });
  for (const r of [0, 0, 0, 0, 0, 0]) ev.push(ball(r));
  let s = E.replay(m, ev);
  assert.equal(s.current, 1);
  assert.equal(s.innings[0].closeReason, "Overs complete");
  assert.equal(E.chase(m, s).target, 7);
  ev.push({ t: "openers", striker: 0, nonStriker: 1, bowler: 0 }, ball(6), ball(1));
  s = E.replay(m, ev);
  assert.equal(s.next, "done");
  assert.equal(s.result.text, "Lions won by 10 wickets (10 balls left)");
});

test("all out with a small squad", () => {
  const m = { teams: [team("Tigers", 3), team("Lions", 3)], battingFirst: 0, rules: { oversPerSide: 5 } };
  const ev = [...start, ball(0, null, { kind: "bowled" }), { t: "batter", player: 2 }, ball(0, null, { kind: "lbw" })];
  const s = E.replay(m, ev);
  assert.equal(s.innings[0].closeReason, "All out");
  assert.equal(s.current, 1);
});

test("milestones: fifty", () => {
  const m = match({ oversPerSide: 20, maxOversPerBowler: 20 });
  const ev = [...start];
  for (let i = 0; i < 6; i++) ev.push(ball(6)); // 36, over ends and strike changes
  ev.push({ t: "bowler", bowler: 1 }, ball(1), ball(6), ball(6), ball(6));
  const s = E.replay(m, ev);
  assert.equal(s.milestones.length, 1);
  assert.equal(s.milestones[0].kind, "fifty");
  assert.equal(s.milestones[0].runs, 54);
});

test("maiden over", () => {
  const s = E.replay(match(), [...start, ball(0), ball(0), ball(1, "lb"), ball(0), ball(0), ball(0)]);
  assert.equal(s.innings[0].bowlers[0].maidens, 1);
});

test("balls are ignored until a bowler is picked", () => {
  const s = E.replay(match(), [...start, ball(0), ball(0), ball(0), ball(0), ball(0), ball(0), ball(4)]);
  assert.equal(s.innings[0].runs, 0);
  assert.equal(s.next, "bowler");
});

test("retired hurt is not a wicket and the batter can come back", () => {
  let ev = [...start, ball(2), { t: "retire", player: 0 }];
  let s = E.replay(match(), ev);
  assert.equal(s.innings[0].wickets, 0);
  assert.equal(s.next, "batter");
  assert.ok(E.availableBatters(match(), s).includes(0));
  ev.push({ t: "batter", player: 0 });
  s = E.replay(match(), ev);
  assert.equal(s.innings[0].batters[0].out, null);
  assert.equal(s.innings[0].batters[0].runs, 2);
});

test("removing or fixing an old ball replays cleanly", () => {
  const out = { kind: "bowled" };
  const ev = [...start, ball(1), ball(0, null, out), { t: "batter", player: 2 }, ball(4)];
  let s = E.replay(match(), ev);
  assert.equal(s.innings[0].wickets, 1);
  // Remove the wicket ball: the original batter stays in and the later "new batter" is skipped.
  const removed = ev.slice(); removed[2] = { t: "void", was: ev[2] };
  s = E.replay(match(), removed);
  const inn = s.innings[0];
  assert.equal(inn.wickets, 0);
  assert.equal(inn.runs, 5);
  assert.deepEqual([inn.striker, inn.nonStriker].sort(), [0, 1]);
  assert.equal(inn.batters.length, 2);
  // Change the single to a two: strike changes and every later total follows.
  const fixed = ev.slice(); fixed[1] = ball(2);
  s = E.replay(match(), fixed);
  assert.equal(s.innings[0].runs, 6);
  // Player 1 keeps strike after the two, so they are the one bowled; player 3 hits the four.
  assert.equal(s.innings[0].batters[0].runs, 2);
  assert.equal(s.innings[0].batters[0].out.kind, "bowled");
  assert.equal(s.innings[0].batters.find((b) => b.player === 2).runs, 4);
});

test("bowler change mid-over: the rest of the over goes to the new bowler, no maiden for either", () => {
  const ev = [...start, ball(0), ball(0), ball(0), { t: "bowler", bowler: 5, mid: true }, ball(0), ball(0), ball(0)];
  const inn = E.replay(match(), ev).innings[0];
  const b0 = inn.bowlers.find((b) => b.player === 0), b5 = inn.bowlers.find((b) => b.player === 5);
  assert.equal(b0.balls, 3);
  assert.equal(b5.balls, 3);
  assert.equal(b0.maidens + b5.maidens, 0);
  assert.equal(inn.lastBowler, 5);
  // Without mid: true a bowler event mid-over is ignored, as before.
  const inn2 = E.replay(match(), [...start, ball(0), { t: "bowler", bowler: 5 }, ball(0)]).innings[0];
  assert.equal(inn2.bowlers.length, 1);
  // Changing a wrongly picked bowler before any ball isn't a split over.
  const inn3 = E.replay(match(), [...start, { t: "bowler", bowler: 5, mid: true }, ball(0), ball(0), ball(0), ball(0), ball(0), ball(0)]).innings[0];
  assert.equal(inn3.bowlers.find((b) => b.player === 5).maidens, 1);
});

test("retired out, timed out and run out before the ball are wickets that aren't balls", () => {
  const ev = [...start, ball(1), { t: "dismiss", kind: "runout", player: 0 }, { t: "batter", player: 2 },
    { t: "dismiss", kind: "retiredout", player: 1 }, { t: "batter", player: 3 }, { t: "dismiss", kind: "timedout", player: 3 }];
  const s = E.replay(match(), ev), inn = s.innings[0];
  assert.equal(inn.wickets, 3);
  assert.equal(inn.legalBalls, 1);
  assert.equal(inn.bowlers[0].wickets, 0);
  assert.equal(E.dismissalText(match(), inn, inn.batters.find((b) => b.player === 1).out), "retired out");
  assert.equal(inn.overs[0].map((b) => b.label).join(" "), "1 W");
  assert.equal(inn.overs[0][1].early, true);
  assert.equal(s.next, "batter");
});

test("obstructing the field and hit the ball twice: wickets without bowler credit", () => {
  const inn = E.replay(match(), [...start, ball(0, null, { kind: "obstruct", player: 1 }), { t: "batter", player: 2 }, ball(0, "nb", { kind: "hittwice" })]).innings[0];
  assert.equal(inn.wickets, 2);
  assert.equal(inn.bowlers[0].wickets, 0);
  assert.equal(E.FREE_HIT_WICKETS.has("hittwice"), true);
  assert.equal(E.FREE_HIT_WICKETS.has("bowled"), false);
});

test("penalty runs: to the batting side now, to the fielding side on their innings", () => {
  let s = E.replay(match(), [...start, { t: "penalty", to: "bat", runs: 5 }, ball(1)]);
  assert.equal(s.innings[0].runs, 6);
  assert.equal(s.innings[0].extras.p, 5);
  assert.equal(s.innings[0].bowlers[0].runs, 1);
  // Fielding side in the first innings: kept until they bat.
  s = E.replay(match({ oversPerSide: 1 }), [...start, { t: "penalty", to: "bowl" }, ball(0), ball(0), ball(0), ball(0), ball(0), ball(0)]);
  assert.equal(s.current, 1);
  assert.equal(s.innings[1].runs, 5);
  assert.equal(s.innings[1].extras.p, 5);
  // Penalty to the chasing side can win the match.
  const second = [{ t: "openers", striker: 0, nonStriker: 1, bowler: 0 }];
  s = E.replay(match({ oversPerSide: 1 }), [...start, ball(4), ball(0), ball(0), ball(0), ball(0), ball(0), ...second, { t: "penalty", to: "bat" }]);
  assert.ok(s.result);
  assert.equal(s.result.winner, 1);
});

test("bowler wide count is balls, wide runs kept separately", () => {
  const b = E.replay(match(), [...start, ball(4, "wd"), ball(0, "wd")]).innings[0].bowlers[0];
  assert.equal(b.wd, 2);
  assert.equal(b.wdRuns, 6);
  assert.equal(b.runs, 6);
});

// Plays a full over of the given runs.
const over6 = (r = 0) => Array.from({ length: 6 }, () => ball(r));

test("no result: abandon ends the match without a winner", () => {
  const s = E.replay(match(), [...start, ball(1), { t: "abandon", text: "No result" }]);
  assert.equal(s.next, "done");
  assert.deepEqual([s.result.winner, s.result.noResult, s.result.text], [null, true, "No result"]);
});

test("rain: overs cut in the first innings carry to the chase, and a revised target decides it", () => {
  const m = match({ oversPerSide: 4, maxOversPerBowler: 1 });
  const bowl = (b) => ({ t: "bowler", bowler: b });
  let s = E.replay(m, [...start, ...over6(1), bowl(1), { t: "overs", overs: 2 }, ...over6(1)]);
  assert.equal(s.current, 1); // 2 overs done, innings closed
  assert.equal(s.innings[0].closeReason, "Overs complete");
  assert.equal(E.oversOf(m, s.innings[1]), 2);
  // Chase with a revised target of 10 off 2 overs.
  const chase = [{ t: "openers", striker: 0, nonStriker: 1, bowler: 0 }, { t: "overs", overs: 2, target: 10 }];
  s = E.replay(m, [...start, ...over6(1), bowl(1), { t: "overs", overs: 2 }, ...over6(1), ...chase, ball(4), ball(4)]);
  assert.equal(E.chase(m, s).target, 10);
  s = E.replay(m, [...start, ...over6(1), bowl(1), { t: "overs", overs: 2 }, ...over6(1), ...chase, ball(4), ball(4), ball(2)]);
  assert.equal(s.result.winner, 1);
  assert.match(s.result.text, /won by 10 wickets \(9 balls left\) \(revised target\)/);
  // Failing the revised target by 2: lost by 2 runs.
  s = E.replay(m, [...start, ...over6(1), bowl(1), { t: "overs", overs: 2 }, ...over6(1), ...chase, ...over6(1), bowl(1), ball(0), ball(0), ball(0), ball(0), ball(0), ball(1)]);
  assert.equal(s.result.winner, 0);
  assert.match(s.result.text, /won by 2 runs \(revised target\)/);
});

test("cut overs shrink the cap per bowler in proportion", () => {
  const m = match({ oversPerSide: 20, maxOversPerBowler: 4 });
  const s = E.replay(m, [...start, { t: "overs", overs: 10 }]);
  assert.equal(E.maxOversPerBowler(m, s.live), 2);
});

test("super over after a tie: second side bats first, winner decided, a second super over after another tie", () => {
  const m = match({ oversPerSide: 1 });
  const inn2 = [{ t: "openers", striker: 0, nonStriker: 1, bowler: 0 }];
  const tie = [...start, ...over6(1), ...inn2, ...over6(1)];
  let s = E.replay(m, tie);
  assert.equal(s.result.text, "Match tied");
  assert.equal(s.result.tie, true);
  s = E.replay(m, [...tie, { t: "superover" }]);
  assert.equal(s.result, null);
  assert.equal(s.live.batting, 1); // Lions batted second, they bat first in the super over
  assert.equal(s.live.superOver, 1);
  assert.equal(s.next, "openers");
  const so1 = [{ t: "superover" }, { t: "openers", striker: 2, nonStriker: 3, bowler: 4 }, ball(6), ball(0, null, { kind: "bowled" }), { t: "batter", player: 4 }, ball(0, null, { kind: "bowled" })];
  s = E.replay(m, [...tie, ...so1]);
  assert.equal(s.live.batting, 0); // two wickets end the super over innings
  assert.equal(s.supers[0].innings[0].closeReason, "All out");
  s = E.replay(m, [...tie, ...so1, { t: "openers", striker: 2, nonStriker: 3, bowler: 4 }, ball(4), ball(4)]);
  assert.equal(s.result.winner, 0);
  assert.equal(s.result.text, "Match tied (Tigers won the super over)");
  // Main innings stay as they were for stats.
  assert.equal(s.innings.length, 2);
  assert.equal(E.allInnings(s).length, 4);
  // Super over tied too: another one.
  s = E.replay(m, [...tie, ...so1, { t: "openers", striker: 2, nonStriker: 3, bowler: 4 }, ...over6(1)]);
  assert.equal(s.result.text, "Match tied (super over tied too)");
  s = E.replay(m, [...tie, ...so1, { t: "openers", striker: 2, nonStriker: 3, bowler: 4 }, ...over6(1), { t: "superover" }]);
  assert.equal(s.live.superOver, 2);
  assert.equal(s.live.batting, 0);
});

test("a 4 that was run isn't a boundary, and the new batter's end can be picked after a run out", () => {
  const inn = E.replay(match(), [...start, { t: "ball", runs: 4, ran: true }]).innings[0];
  assert.equal(inn.batters[0].runs, 4);
  assert.equal(inn.batters[0].fours, 0);
  // 1 run then the striker (now at the other end) is run out; new batter goes to the striker's end.
  let s = E.replay(match(), [...start, { t: "ball", runs: 1, wicket: { kind: "runout", player: 1, newEnd: "striker" } }]);
  assert.equal(s.live.striker, null);
  assert.equal(s.live.nonStriker, 0);
  s = E.replay(match(), [...start, { t: "ball", runs: 1, wicket: { kind: "runout", player: 1, newEnd: "nonstriker" } }]);
  assert.equal(s.live.striker, 0);
  assert.equal(s.live.nonStriker, null);
});

test("no-ball worth 2 and wides worth 0 when the match says so", () => {
  const inn = E.replay(match({ noBallRuns: 2, wideRuns: 0 }), [...start, ball(0, "nb"), ball(0, "wd")]).innings[0];
  assert.equal(inn.runs, 2);
  assert.equal(inn.legalBalls, 0);
});

test("rain ends the chase: the par score decides it, level par is a tie", () => {
  const m = match({ oversPerSide: 2, maxOversPerBowler: 1 });
  const inn2 = [{ t: "openers", striker: 0, nonStriker: 1, bowler: 0 }];
  const base = [...start, ...over6(2), { t: "bowler", bowler: 1 }, ...over6(2), ...inn2, ball(1), ball(1), ball(1)];
  let s = E.replay(m, base);
  // 24 off 12 balls: after 3 balls the average-run-rate par is 6, and 5 off 1 over is the fair target.
  assert.equal(E.parAt(m, s), 6);
  assert.equal(E.fairTarget(m, s, 1), 13);
  s = E.replay(m, [...base, { t: "par", par: 2 }]);
  assert.equal(s.result.winner, 1);
  assert.match(s.result.text, /Lions won by 10 wickets \(rain, par 2\)/);
  s = E.replay(m, [...base, { t: "par", par: 6 }]);
  assert.equal(s.result.winner, 0);
  assert.match(s.result.text, /Tigers won by 3 runs \(rain, par 6\)/);
  s = E.replay(m, [...base, { t: "par", par: 3 }]);
  assert.equal(s.result.tie, true);
  assert.equal(s.live.closeReason, "Rain");
  // Not allowed in the first innings.
  assert.equal(E.replay(m, [...start, ball(1), { t: "par", par: 0 }]).result, null);
});

test("a tie or no result can be settled: boundary count, bowl-out, toss or seed", () => {
  const m = match({ oversPerSide: 1 });
  const tie = [...start, ...over6(1), { t: "openers", striker: 0, nonStriker: 1, bowler: 0 }, ...over6(1)];
  let s = E.replay(m, [...tie, { t: "decide", team: 1, how: "bowlout" }]);
  assert.equal(s.result.winner, 1);
  assert.equal(s.result.tie, true);
  assert.equal(s.result.text, "Match tied (Lions won the bowl-out)");
  // Once decided, no super over and no second decider.
  assert.equal(E.replay(m, [...tie, { t: "decide", team: 1, how: "bowlout" }, { t: "superover" }]).result.winner, 1);
  assert.equal(E.replay(m, [...tie, { t: "decide", team: 1, how: "toss" }, { t: "decide", team: 0, how: "toss" }]).result.winner, 1);
  s = E.replay(m, [...start, ball(4), { t: "abandon" }, { t: "decide", team: 0, how: "seed" }]);
  assert.equal(s.result.noResult, true);
  assert.equal(s.result.text, "No result (Tigers go through as the higher seed)");
  // A match with a winner can't be "decided" again.
  assert.equal(E.replay(m, [...start, ...over6(1), { t: "openers", striker: 0, nonStriker: 1, bowler: 0 }, ball(6), ball(6), { t: "decide", team: 0 }]).result.winner, 1);
  assert.deepEqual(E.boundaries(E.replay(m, [...start, ball(4), ball(6), { t: "ball", runs: 4, ran: true }])), [2, 0]);
});

test("tie: the scorer can share the points; called off: points shared or none", () => {
  const m = match({ oversPerSide: 1 });
  const tie = [...start, ...over6(1), { t: "openers", striker: 0, nonStriker: 1, bowler: 0 }, ...over6(1)];
  let s = E.replay(m, [...tie, { t: "split" }]);
  assert.equal(s.result.points, "split");
  assert.equal(s.result.text, "Match tied (points shared)");
  // Once shared, no super over or decider.
  assert.equal(E.replay(m, [...tie, { t: "split" }, { t: "superover" }]).result.points, "split");
  assert.equal(E.replay(m, [...tie, { t: "split" }, { t: "decide", team: 0, how: "toss" }]).result.winner, null);
  s = E.replay(m, [...start, ball(1), { t: "abandon", points: "none" }]);
  assert.equal(s.result.points, "none");
  assert.equal(s.result.text, "No result (no points)");
  assert.equal(E.replay(m, [...start, ball(1), { t: "abandon", points: "split" }]).result.text, "No result");
});
