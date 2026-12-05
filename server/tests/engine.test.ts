/**
 * Headless unit test for the transport-agnostic DixitRoom authority.
 * No Firestore — plays full games in-process.
 * Run: tsx server/tests/engine.test.ts
 */
import { DixitRoom, TOTAL_CARDS } from '../../src/game/room';
import { calculateRoundScores } from '../../src/game/scoring';

let pass = 0, fail = 0;
const assert = (c: boolean, m: string) => { c ? (pass++, console.log('[PASS] ' + m)) : (fail++, console.log('[FAIL] ' + m)); };

function setup(n: number, settings?: any) {
  const uids = Array.from({ length: n }, (_, i) => 'u' + i);
  const room = DixitRoom.create(uids[0], 'P0', '🔮', undefined, settings);
  for (let i = 1; i < n; i++) room.join(uids[i], 'P' + i, '🌟');
  return { room, uids };
}

function playFull(n: number) {
  const { room, uids } = setup(n, { winningScore: 6 });
  assert(room.data.players.length === n, `${n}p: ${n} მოთამაშე`);

  // Min 3 players enforced.
  const solo = DixitRoom.create('x', 'X', '🔮');
  assert(!!solo.startGame('x').error, 'startGame უარყოფილია <3 მოთამაშეზე');

  const start = room.startGame(uids[0]);
  assert(!start.error, `${n}p: თამაში დაიწყო`);
  assert(room.data.phase === 'STORYTELLER_SELECTING', `${n}p: STORYTELLER_SELECTING`);
  assert(uids.every((u) => (room.data.playerHands[u] || []).length === room.data.settings.handSize), `${n}p: ხელები დარიგდა (${room.data.settings.handSize})`);

  // Privacy: public state during STORYTELLER_SELECTING has no revealed cards.
  assert(room.getPublicState().revealedCards === undefined, `${n}p: ბარათები ჯერ არ ვლინდება`);

  const nonSt = () => room.data.players.filter((p) => p.id !== room.data.storytellerPlayerId);
  let guard = 0;
  let sawVotingPrivacy = false;
  const seenCards = new Set<string>();
  const seenUrls = new Set<string>();
  let repeat = false, dupInHand = false;
  const recordHands = () => Object.values(room.data.playerHands).forEach((h) => {
    const ids = h.map((c) => c.id);
    if (new Set(ids).size !== ids.length || new Set(h.map((c) => c.url)).size !== h.length) dupInHand = true;
    h.forEach((c) => {
      if (!seenCards.has(c.id) && seenUrls.has(c.url)) repeat = true;
      seenCards.add(c.id); seenUrls.add(c.url);
    });
  });
  while (room.data.phase !== 'GAME_OVER' && guard < 400) {
    guard++;
    const d = room.data;
    recordHands();
    switch (d.phase) {
      case 'STORYTELLER_SELECTING': {
        const st = d.storytellerPlayerId!;
        room.submitClueAndCard(st, 'მინიშნება', d.playerHands[st][0].id);
        break;
      }
      case 'PLAYERS_SELECTING': {
        nonSt().forEach((p) => {
          if (!d.submissions.some((s) => s.playerId === p.id)) room.submitPlayerCard(p.id, d.playerHands[p.id][0].id);
        });
        break;
      }
      case 'VOTING': {
        // Revealed cards must not leak owner ids in the public view.
        const pubReveal = room.getPublicState().revealedCards || [];
        if (pubReveal.length > 0) {
          sawVotingPrivacy = pubReveal.every((c: any) => c.ownerPlayerId === undefined);
        }
        nonSt().forEach((p) => {
          if (!d.votes.some((v) => v.voterId === p.id)) {
            const mySub = d.submissions.find((s) => s.playerId === p.id);
            const target = d.shuffledRevealedCards.find((rc) => !mySub || rc.cardId !== mySub.cardId);
            if (target) room.submitVote(p.id, target.cardId);
          }
        });
        break;
      }
      case 'ROUND_RESULTS':
      case 'SCORING':
        room.onTimerExpired();
        break;
      default:
        room.onTimerExpired();
        break;
    }
  }

  assert(room.data.phase === 'GAME_OVER', `${n}p: თამაში დასრულდა (guard=${guard})`);
  assert(!dupInHand, `${n}p: ხელში ორი ერთნაირი ბარათი არასდროს ყოფილა`);
  assert(!repeat, `${n}p: არცერთი სურათი არ განმეორდა თამაშში (${seenCards.size} უნიკალური)`);
  assert(!!room.data.winnerPlayerId, `${n}p: გამარჯვებული განისაზღვრა`);
  assert(sawVotingPrivacy, `${n}p: ხმის მიცემისას ბარათების მფლობელი დამალულია`);
  const maxScore = Math.max(...room.data.players.map((p) => p.score));
  assert(maxScore >= 6, `${n}p: გამარჯვებულმა მიაღწია სამიზნე ქულას (${maxScore})`);
}

console.log('=== DIXIT ENGINE TESTS ===');
for (const n of [3, 4, 6]) playFull(n);

// Storyteller rotation across a round.
{
  const { room, uids } = setup(3);
  room.startGame(uids[0]);
  const st1 = room.data.storytellerPlayerId;
  room.submitClueAndCard(st1!, 'x', room.data.playerHands[st1!][0].id);
  room.data.players.filter((p) => p.id !== st1).forEach((p) => room.submitPlayerCard(p.id, room.data.playerHands[p.id][0].id));
  room.data.players.filter((p) => p.id !== st1).forEach((p) => {
    const target = room.data.shuffledRevealedCards.find((rc) => rc.ownerPlayerId !== p.id)!;
    room.submitVote(p.id, target.cardId);
  });
  room.onTimerExpired(); // ROUND_RESULTS -> next round
  assert(room.data.storytellerPlayerId !== st1, 'მთხრობელი შეიცვალა შემდეგ რაუნდში');
}

// Scoring rules.
{
  const players = ['s', 'a', 'b', 'c'].map((id) => ({ id, displayName: id, avatarUrl: '', score: 10 }));
  const subs = players.map((p) => ({ playerId: p.id, cardId: 'c_' + p.id, isStorytellerCard: p.id === 's', revealPosition: 0, submittedAt: 0, autoSubmitted: false }));
  const vote = (voterId: string, cardId: string) => ({ voterId, cardId, submittedAt: 0, autoSubmitted: false });
  const all = calculateRoundScores('s', subs, [vote('a', 'c_s'), vote('b', 'c_s'), vote('c', 'c_s')], players);
  assert(all.find((r) => r.playerId === 's')!.newTotalScore === 7, 'ყველამ გამოიცნო → მთხრობელს -3');
  assert(all.find((r) => r.playerId === 'a')!.totalRoundPoints === 2, 'ყველამ გამოიცნო → სხვებს +2');
  const none = calculateRoundScores('s', subs, [vote('a', 'c_b'), vote('b', 'c_a'), vote('c', 'c_a')], players);
  assert(none.find((r) => r.playerId === 's')!.newTotalScore === 8, 'ვერავინ გამოიცნო → მთხრობელს -2');
  assert(none.find((r) => r.playerId === 'a')!.totalRoundPoints === 4, 'ვერავინ გამოიცნო → სხვებს +2 + ბლეფი');
  const some = calculateRoundScores('s', subs, [vote('a', 'c_s'), vote('b', 'c_a'), vote('c', 'c_s')], players);
  assert(some.find((r) => r.playerId === 's')!.totalRoundPoints === 3, 'ზოგმა გამოიცნო → მთხრობელს +3');
  const low = calculateRoundScores('s', subs, [vote('a', 'c_s'), vote('b', 'c_s'), vote('c', 'c_s')], players.map((p) => ({ ...p, score: 1 })));
  assert(low.find((r) => r.playerId === 's')!.newTotalScore === 0, 'ქულა 0-ზე ქვემოთ არ ჩადის');
}

// No round limit: a game with an unreachable target runs until the deck is exhausted.
{
  const { room, uids } = setup(5, { winningScore: 10000 });
  room.startGame(uids[0]);
  let rounds = 0, guard = 0;
  while (room.data.phase !== 'GAME_OVER' && guard++ < 5000) {
    const d = room.data;
    const others = d.players.filter((p) => p.id !== d.storytellerPlayerId);
    if (d.phase === 'STORYTELLER_SELECTING') room.submitClueAndCard(d.storytellerPlayerId!, 'x', d.playerHands[d.storytellerPlayerId!][0].id);
    else if (d.phase === 'PLAYERS_SELECTING') others.forEach((p) => room.submitPlayerCard(p.id, d.playerHands[p.id][0].id));
    else if (d.phase === 'VOTING') others.forEach((p) => room.submitVote(p.id, d.shuffledRevealedCards.find((rc) => rc.ownerPlayerId !== p.id)!.cardId));
    else { rounds++; room.onTimerExpired(); }
  }
  assert(rounds >= Math.floor((TOTAL_CARDS - 30) / 5), `რაუნდების ლიმიტი არ არის (${rounds} რაუნდი, ${TOTAL_CARDS} ბარათი)`);
  assert(room.data.phase === 'GAME_OVER', 'დასტა რომ ამოიწურა, თამაში დასრულდა');
}

// Host can kick a stuck player and the round continues.
{
  const { room, uids } = setup(4);
  room.startGame(uids[0]);
  const st = room.data.storytellerPlayerId!;
  room.submitClueAndCard(st, 'x', room.data.playerHands[st][0].id);
  const others = room.data.players.filter((p) => p.id !== st);
  others.slice(0, 2).forEach((p) => room.submitPlayerCard(p.id, room.data.playerHands[p.id][0].id));
  room.kick(uids[0], others[2].id === uids[0] ? others[1].id : others[2].id);
  assert(room.data.phase === 'VOTING', 'გაჭედილი მოთამაშის გაგდების შემდეგ თამაში გაგრძელდა');
}

console.log(`\n=== SUMMARY: ${pass} Passed, ${fail} Failed ===`);
process.exit(fail > 0 ? 1 : 0);
