/**
 * DixitRoom — transport-agnostic single-room authority (ported from the old
 * WebSocket server/roomManager.ts). Holds one room's full state, exposes an
 * action method per former action, and produces a public state + per-player
 * private state. Knows nothing about Firestore; the host browser drives it.
 *
 * Players are keyed by their Firebase Auth uid (was: generated playerId).
 * All state is plain/serialisable (no Map/Set) so it round-trips through
 * Firestore. Phase timers are not run here — the host schedules
 * onTimerExpired() from phaseEndsAt. The deck is the curated DEFAULT_CARDS set.
 */
import {
  Card, CardSubmission, CardVote, ChatMessage, GamePhase, Player,
  PrivatePlayerState, PublicGameState, RoomSettings, RoundScoreDetail,
} from '../types';
import { DEFAULT_CARDS } from '../data/defaultCards';
import { calculateRoundScores } from './scoring';

export interface DixitState {
  id: string;
  code: string;
  name: string;
  hostPlayerId: string;
  phase: GamePhase;
  roundNumber: number;
  storytellerPlayerId: string | null;
  clue: string | null;
  storytellerCardId: string | null;
  players: Player[];
  settings: RoomSettings;
  /** Remaining draw pile, as card ids. Cards are never reshuffled back in, so
   * no picture is seen twice in one game. */
  deck: string[];
  usedCardIds: string[];
  playerHands: Record<string, Card[]>;
  submissions: CardSubmission[];
  shuffledRevealedCards: Array<{ cardId: string; url: string; thumbnailUrl: string; position: number; ownerPlayerId: string }>;
  votes: CardVote[];
  lastRoundScores: RoundScoreDetail[] | null;
  winnerPlayerId: string | null;
  phaseStartedAt: number;
  phaseEndsAt: number | null;
  gameHistoryCount: number;
  _deleted?: boolean;
}

export type Result = { error?: string };
// De-duplicate the library by id and by image URL so two different ids can
// never show the same picture.
const POOL: Card[] = (() => {
  const seenIds = new Set<string>();
  const seenUrls = new Set<string>();
  const out: Card[] = [];
  for (const c of DEFAULT_CARDS) {
    if (seenIds.has(c.id) || seenUrls.has(c.url)) continue;
    seenIds.add(c.id); seenUrls.add(c.url);
    out.push(c);
  }
  return out;
})();
const CARD_BY_ID = new Map(POOL.map((c) => [c.id, c] as const));
export const cardById = (id: string): Card | undefined => CARD_BY_ID.get(id);
export const TOTAL_CARDS = POOL.length;

function shuffle<T>(arr: T[]): T[] {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}

export const DEFAULT_SETTINGS: RoomSettings = {
  maxPlayers: 8, winningScore: 30, maxRounds: 0, handSize: 6,
  clueTimer: 60, cardTimer: 60, votingTimer: 45, resultsTimer: 12,
  language: 'ka', threePlayerVariant: false, publicRoom: true,
  allowSpectators: true, requireWrittenClue: false, imageProvider: 'all',
};

/** The whole library, shuffled. Every card appears at most once per game. */
function selectGameDeck(): string[] {
  return shuffle(POOL.map((c) => c.id));
}

export class DixitRoom {
  data: DixitState;
  pendingChat: ChatMessage[] = [];

  constructor(data: DixitState) { this.data = data; }

  static create(hostUid: string, displayName: string, avatarUrl: string, roomName?: string, settings?: Partial<RoomSettings>): DixitRoom {
    const code = genCode();
    const host: Player = {
      id: hostUid, displayName: displayName || 'მთხრობელი 1', avatarUrl: avatarUrl || '🔮',
      isHost: true, isReady: true, isConnected: true, isSpectator: false,
      seatNumber: 1, score: 0, reconnectToken: hostUid, joinedAt: Date.now(),
    };
    const data: DixitState = {
      id: `room_${code}`, code, name: roomName || `DreamClue ოთახი #${code}`,
      hostPlayerId: hostUid, phase: 'LOBBY', roundNumber: 0,
      storytellerPlayerId: null, clue: null, storytellerCardId: null,
      players: [host], settings: { ...DEFAULT_SETTINGS, ...settings },
      deck: selectGameDeck(), usedCardIds: [], playerHands: {},
      submissions: [], shuffledRevealedCards: [], votes: [],
      lastRoundScores: null, winnerPlayerId: null,
      phaseStartedAt: Date.now(), phaseEndsAt: null, gameHistoryCount: 0,
    };
    return new DixitRoom(data);
  }

  static rehydrate(data: DixitState): DixitRoom {
    // Older saves stored the deck as full Card objects; normalise to ids and
    // drop anything no longer in the library.
    const deck = (data.deck || []).map((c: any) => (typeof c === 'string' ? c : c?.id)).filter((id: string) => CARD_BY_ID.has(id));
    data.deck = deck;
    data.usedCardIds = data.usedCardIds || [];
    data.playerHands = data.playerHands || {};
    return new DixitRoom(data);
  }

  flushChat(): ChatMessage[] { const out = this.pendingChat; this.pendingChat = []; return out; }
  private getPlayer(id: string | null) { return id ? this.data.players.find(p => p.id === id) : undefined; }
  private activePlayers() { return this.data.players.filter(p => !p.isSpectator); }
  private nonStorytellers() { return this.activePlayers().filter(p => p.id !== this.data.storytellerPlayerId); }

  private say(text: string) {
    this.pendingChat.push({
      id: `sys_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      playerId: 'system', playerName: 'DreamClue Bot', playerAvatar: '🔮',
      message: text, timestamp: Date.now(), isSystem: true,
    });
  }

  private setPhase(phase: GamePhase, timerSeconds: number | null) {
    this.data.phase = phase;
    this.data.phaseStartedAt = Date.now();
    this.data.phaseEndsAt = timerSeconds ? Date.now() + timerSeconds * 1000 : null;
  }

  // ---- lobby ----
  join(uid: string, displayName: string, avatarUrl: string): Result {
    const d = this.data;
    if (d.players.some(p => p.id === uid)) { const p = this.getPlayer(uid)!; p.isConnected = true; return {}; }
    if (d.players.length >= d.settings.maxPlayers) return { error: 'ოთახი სავსეა (Room is full)' };
    const newPlayer: Player = {
      id: uid, displayName: displayName || `მოთამაშე ${d.players.length + 1}`, avatarUrl: avatarUrl || '🌟',
      isHost: false, isReady: false, isConnected: true, isSpectator: d.phase !== 'LOBBY',
      seatNumber: d.players.length + 1, score: 0, reconnectToken: uid, joinedAt: Date.now(),
    };
    d.players.push(newPlayer);
    this.say(`${newPlayer.displayName} შემოუერთდა ოთახს`);
    return {};
  }

  reconnect(uid: string): Result { const p = this.getPlayer(uid); if (p) p.isConnected = true; return {}; }

  leave(uid: string): Result {
    const d = this.data;
    const idx = d.players.findIndex(p => p.id === uid);
    if (idx === -1) return {};
    const wasStoryteller = d.storytellerPlayerId === uid;
    const [leaving] = d.players.splice(idx, 1);
    delete d.playerHands[uid];
    // Drop any pending input from the player who left so the counts stay
    // consistent and the remaining players aren't blocked waiting on them.
    d.votes = d.votes.filter(v => v.voterId !== uid);
    if (d.phase === 'PLAYERS_SELECTING') d.submissions = d.submissions.filter(s => s.playerId !== uid);
    this.say(`${leaving.displayName} დატოვა ოთახი`);
    if (d.hostPlayerId === uid && d.players.length > 0) {
      d.players[0].isHost = true; d.hostPlayerId = d.players[0].id;
      this.say(`${d.players[0].displayName} გახდა ახალი მასპინძელი`);
    }
    if (d.players.length === 0) { d._deleted = true; return {}; }
    this.recoverAfterDeparture(wasStoryteller);
    return {};
  }

  /**
   * Keep the game moving after someone leaves mid-round — without ever forcing a
   * move for the players who stayed. If the round can now complete on its own it
   * advances; if the storyteller is the one who left, the round is handled
   * gracefully instead of deadlocking.
   */
  private recoverAfterDeparture(wasStoryteller: boolean) {
    const d = this.data;
    if (d.phase === 'LOBBY' || d.phase === 'GAME_OVER') return;
    const active = this.activePlayers();

    // Not enough players left to keep playing — stop the game gracefully.
    if (active.length < 3) {
      d.winnerPlayerId = [...d.players].sort((a, b) => b.score - a.score)[0]?.id ?? null;
      this.setPhase('GAME_OVER', null);
      this.say('მოთამაშეები ვეღარ ჰყოფნის თამაშს — თამაში შეჩერდა. დანარჩენებს შეუძლიათ ახლიდან დაწყება.');
      return;
    }

    if (wasStoryteller) {
      if (d.phase === 'STORYTELLER_SELECTING') {
        // Storyteller left before giving a clue — pass the role on and keep waiting.
        d.submissions = [];
        d.storytellerPlayerId = active[0].id;
        this.say(`მთხრობელი გავიდა. ახალი მთხრობელია: ${this.getPlayer(d.storytellerPlayerId)?.displayName || ''}. თამაში გრძელდება.`);
      } else {
        // Clue already given but the storyteller is gone — abandon this round
        // (no fair way to score it) and deal a fresh one for the others.
        this.say('მთხრობელი გავიდა — მიმდინარე რაუნდი უქმდება, დანარჩენები აგრძელებენ.');
        this.abandonRound(active[0].id);
      }
      return;
    }

    // A non-storyteller left: the phase may now be complete with fewer players.
    if (d.phase === 'PLAYERS_SELECTING' && d.submissions.length >= this.nonStorytellers().length + 1) {
      this.proceedToRevealing();
    } else if (d.phase === 'VOTING' && d.votes.length >= this.nonStorytellers().length) {
      this.proceedToScoring();
    }
  }

  /** Reset the current round and restart it with a given storyteller (no score change). */
  private abandonRound(nextStorytellerId: string) {
    const d = this.data;
    d.submissions = []; d.votes = []; d.clue = null; d.storytellerCardId = null; d.shuffledRevealedCards = [];
    this.dealCards(d.settings.handSize);
    d.storytellerPlayerId = nextStorytellerId;
    this.setPhase('STORYTELLER_SELECTING', null);
    this.say(`ახალი მთხრობელია: ${this.getPlayer(d.storytellerPlayerId)?.displayName || ''}.`);
  }

  /** Host removes a player (e.g. someone whose phone died and blocks the round). */
  kick(uid: string, targetId: string): Result {
    const d = this.data;
    if (d.hostPlayerId !== uid || targetId === uid) return {};
    if (!this.getPlayer(targetId)) return {};
    return this.leave(targetId);
  }

  /** Skip the results screen. Host may do it anytime; others once the timer ran out. */
  nextRound(uid: string): Result {
    const d = this.data;
    if (d.phase !== 'ROUND_RESULTS') return {};
    const timerDone = !d.phaseEndsAt || Date.now() >= d.phaseEndsAt - 1000;
    if (d.hostPlayerId !== uid && !timerDone) return {};
    return this.onTimerExpired();
  }

  toggleReady(uid: string): Result {
    const p = this.getPlayer(uid);
    if (p && this.data.phase === 'LOBBY') p.isReady = !p.isReady;
    return {};
  }

  updateSettings(uid: string, s: Partial<RoomSettings>): Result {
    const d = this.data;
    if (d.hostPlayerId !== uid) return {};
    const next = { ...d.settings, ...s };
    if (d.phase !== 'LOBBY') {
      next.maxPlayers = d.settings.maxPlayers;
      next.handSize = d.settings.handSize;
      next.threePlayerVariant = d.settings.threePlayerVariant;
    }
    d.settings = next;
    return {};
  }

  updateProfile(uid: string, displayName: string, avatarUrl: string): Result {
    const p = this.getPlayer(uid);
    if (!p || this.data.phase !== 'LOBBY') return {};
    const nextName = displayName.trim().substring(0, 32);
    const nextAvatar = avatarUrl.trim().substring(0, 16);
    if (nextName) p.displayName = nextName;
    if (nextAvatar) p.avatarUrl = nextAvatar;
    return {};
  }

  startGame(uid: string): Result {
    const d = this.data;
    if (d.hostPlayerId !== uid || (d.phase !== 'LOBBY' && d.phase !== 'GAME_OVER')) return {};
    if (d.players.length < 3) return { error: 'თამაშის დასაწყებად საჭიროა მინიმუმ 3 მოთამაშე!' };
    // Everyone in the room (including people who joined mid-game as
    // spectators) takes part in a fresh game, up to the seat limit.
    d.players.forEach((p, i) => { p.score = 0; p.isReady = true; p.isSpectator = i >= d.settings.maxPlayers; });
    d.roundNumber = 1;
    d.deck = selectGameDeck();
    d.usedCardIds = [];
    d.playerHands = {};
    d.winnerPlayerId = null;
    d.lastRoundScores = null;
    d.submissions = []; d.votes = []; d.clue = null; d.storytellerCardId = null; d.shuffledRevealedCards = [];
    d.storytellerPlayerId = this.activePlayers()[0].id;
    this.dealCards(d.settings.handSize);
    // No auto-advance timer on input phases: the game waits for the players
    // themselves and never plays a move on anyone's behalf.
    this.setPhase('STORYTELLER_SELECTING', null);
    this.say(`თამაში დაიწყო! რაუნდი 1. მთხრობელია: ${this.getPlayer(d.storytellerPlayerId)?.displayName || ''}`);
    return {};
  }

  submitClueAndCard(uid: string, clue: string, cardId: string): Result {
    const d = this.data;
    if (d.phase !== 'STORYTELLER_SELECTING' || d.storytellerPlayerId !== uid) return {};
    const hand = d.playerHands[uid] || [];
    const cardIndex = hand.findIndex(c => c.id === cardId);
    if (cardIndex === -1) return { error: 'ეს ბარათი არ გაქვთ ხელში!' };
    const nextClue = clue.trim().substring(0, 120);
    if (d.settings.requireWrittenClue && !nextClue) return { error: 'ჩაწერეთ მინიშნება' };
    d.clue = nextClue || 'მინიშნება ითქვა სიტყვიერად';
    d.storytellerCardId = cardId;
    hand.splice(cardIndex, 1);
    d.playerHands[uid] = hand;
    d.submissions = [{ playerId: uid, cardId, isStorytellerCard: true, revealPosition: -1, submittedAt: Date.now(), autoSubmitted: false }];
    this.setPhase('PLAYERS_SELECTING', null);
    this.say(d.settings.requireWrittenClue ? `მთხრობელმა დაწერა მინიშნება: „${d.clue}“` : 'მთხრობელმა აირჩია ბარათი და მინიშნება სიტყვიერად თქვა');
    return {};
  }

  submitPlayerCard(uid: string, cardId: string): Result {
    const d = this.data;
    if (d.phase !== 'PLAYERS_SELECTING' || uid === d.storytellerPlayerId) return {};
    const hand = d.playerHands[uid] || [];
    const existingSubIndex = d.submissions.findIndex(s => s.playerId === uid);
    const cardIndex = hand.findIndex(c => c.id === cardId);
    if (cardIndex === -1 && (existingSubIndex === -1 || d.submissions[existingSubIndex].cardId !== cardId)) return { error: 'ეს ბარათი არ გაქვთ ხელში!' };
    if (existingSubIndex !== -1) {
      const oldSub = d.submissions[existingSubIndex];
      if (oldSub.cardId === cardId) return {}; // same card re-sent — nothing to do
      const oldCard = cardById(oldSub.cardId);
      if (oldCard && !hand.some(c => c.id === oldCard.id)) hand.push(oldCard);
      d.submissions.splice(existingSubIndex, 1);
    }
    const cIdx = hand.findIndex(c => c.id === cardId);
    if (cIdx !== -1) hand.splice(cIdx, 1);
    d.playerHands[uid] = hand;
    d.submissions.push({ playerId: uid, cardId, isStorytellerCard: false, revealPosition: -1, submittedAt: Date.now(), autoSubmitted: false });
    if (d.submissions.length >= this.nonStorytellers().length + 1) this.proceedToRevealing();
    return {};
  }

  private proceedToRevealing() {
    const d = this.data;
    const shuffledSubs = shuffle([...d.submissions]);
    d.shuffledRevealedCards = shuffledSubs.map((sub, index) => {
      sub.revealPosition = index;
      const cardObj = cardById(sub.cardId);
      return {
        cardId: sub.cardId,
        url: cardObj ? cardObj.url : '',
        thumbnailUrl: cardObj ? cardObj.thumbnailUrl : '',
        position: index, ownerPlayerId: sub.playerId,
      };
    });
    d.votes = [];
    this.setPhase('VOTING', null);
    this.say('ყველა ბარათი არეულია და გამოვლენილია! დაიწყო ხმის მიცემა.');
  }

  submitVote(uid: string, cardId: string): Result {
    const d = this.data;
    if (d.phase !== 'VOTING' || uid === d.storytellerPlayerId) return {};
    const mySub = d.submissions.find(s => s.playerId === uid);
    if (mySub && mySub.cardId === cardId) return { error: 'საკუთარ ბარათზე ხმის მიცემა აკრძალულია!' };
    if (!d.shuffledRevealedCards.some(rc => rc.cardId === cardId)) return {};
    if (!this.getPlayer(uid) || this.getPlayer(uid)!.isSpectator) return {};
    const existing = d.votes.findIndex(v => v.voterId === uid);
    if (existing !== -1) d.votes.splice(existing, 1);
    d.votes.push({ voterId: uid, cardId, submittedAt: Date.now(), autoSubmitted: false });
    const activeVoters = this.nonStorytellers();
    if (d.votes.length >= activeVoters.length) this.proceedToScoring();
    return {};
  }

  private proceedToScoring() {
    const d = this.data;
    const profiles = d.players.map(p => ({ id: p.id, displayName: p.displayName, avatarUrl: p.avatarUrl, score: p.score }));
    const roundScores = calculateRoundScores(d.storytellerPlayerId!, d.submissions, d.votes, profiles);
    roundScores.forEach(sd => { const pl = d.players.find(p => p.id === sd.playerId); if (pl) pl.score = sd.newTotalScore; });
    d.lastRoundScores = roundScores;
    // The game ends only on points (no round limit) — or, as in the board
    // game, when the draw pile can no longer refill everyone's hand, since
    // pictures are never reused within a game.
    const winner = d.players.find(p => p.score >= d.settings.winningScore);
    const cardsNeeded = this.activePlayers().length; // one per player per round
    const deckExhausted = d.deck.length < cardsNeeded;
    if (winner || deckExhausted) {
      if (!winner && deckExhausted) this.say('ბარათები ამოიწურა — თამაში სრულდება!');
      const sorted = [...d.players].sort((a, b) => b.score - a.score);
      d.winnerPlayerId = sorted[0].id;
    }
    this.setPhase('ROUND_RESULTS', d.settings.resultsTimer);
  }

  private startNextRound() {
    const d = this.data;
    d.roundNumber += 1;
    d.submissions = []; d.votes = []; d.clue = null; d.storytellerCardId = null; d.shuffledRevealedCards = [];
    this.dealCards(d.settings.handSize);
    const active = this.activePlayers();
    const idx = active.findIndex(p => p.id === d.storytellerPlayerId);
    d.storytellerPlayerId = active[(idx + 1) % active.length].id;
    this.setPhase('STORYTELLER_SELECTING', null);
    this.say(`რაუნდი ${d.roundNumber}. ახალი მთხრობელია: ${this.getPlayer(d.storytellerPlayerId)?.displayName || ''}`);
  }

  /**
   * Host calls this when the current phase timer (phaseEndsAt) elapses. Only the
   * ROUND_RESULTS screen is timed — it simply advances to the next round (or ends
   * the game). Input phases (clue / card / voting) have no timer and are never
   * auto-completed: the engine never plays a move on a player's behalf.
   */
  onTimerExpired(): Result {
    const d = this.data;
    if (d.phase === 'ROUND_RESULTS') {
      if (d.winnerPlayerId) {
        this.setPhase('GAME_OVER', null);
        const w = this.getPlayer(d.winnerPlayerId);
        this.say(`🏆 თამაში დასრულდა! გამარჯვებულია: ${w?.displayName || ''}!`);
      } else {
        this.startNextRound();
      }
    }
    return {};
  }

  /**
   * Top every active player's hand up to targetHandSize from the draw pile.
   * Cards are never reshuffled back in and a card already held, on the table or
   * used earlier this game is never dealt again, so nobody sees a repeat and no
   * hand can hold two copies of the same picture.
   */
  private dealCards(targetHandSize: number) {
    const d = this.data;
    const used = new Set(d.usedCardIds);
    const seenUrls = new Set<string>();
    for (const id of used) { const c = cardById(id); if (c) seenUrls.add(c.url); }
    Object.values(d.playerHands).forEach(h => h.forEach(c => { used.add(c.id); seenUrls.add(c.url); }));
    this.activePlayers().forEach(player => {
      const hand = (d.playerHands[player.id] || []).filter((c, i, arr) => arr.findIndex(x => x.id === c.id) === i);
      while (hand.length < targetHandSize && d.deck.length > 0) {
        const id = d.deck.pop()!;
        const card = cardById(id);
        if (!card || used.has(id) || seenUrls.has(card.url)) continue;
        used.add(id); seenUrls.add(card.url);
        hand.push(card);
      }
      d.playerHands[player.id] = hand;
    });
    d.usedCardIds = [...used];
  }

  // ---- views ----
  getPublicState(): PublicGameState {
    const d = this.data;
    const revealed = (d.phase === 'VOTING' || d.phase === 'SCORING' || d.phase === 'ROUND_RESULTS')
      ? d.shuffledRevealedCards.map(rc => ({ cardId: rc.cardId, url: rc.url, thumbnailUrl: rc.thumbnailUrl, position: rc.position }))
      : undefined;
    return {
      roomId: d.id, roomCode: d.code, roomName: d.name, hostPlayerId: d.hostPlayerId,
      phase: d.phase, roundNumber: d.roundNumber, storytellerPlayerId: d.storytellerPlayerId,
      clue: d.clue, players: d.players, settings: d.settings,
      revealedCards: revealed,
      storytellerCardId: (d.phase === 'SCORING' || d.phase === 'ROUND_RESULTS') ? d.storytellerCardId : null,
      submissionsCount: d.submissions.length,
      targetSubmissionsCount: this.activePlayers().length,
      votesCount: d.votes.length,
      targetVotesCount: this.nonStorytellers().length,
      submittedPlayerIds: d.submissions.map(s => s.playerId),
      votedPlayerIds: d.votes.map(v => v.voterId),
      phaseEndsAt: d.phaseEndsAt, serverTime: Date.now(),
      lastRoundScores: d.lastRoundScores, winnerPlayerId: d.winnerPlayerId,
      usedCardCount: d.usedCardIds.length, totalCardCount: POOL.length,
      deckRemaining: d.deck.length,
      gameHistoryCount: d.gameHistoryCount,
    };
  }

  getPrivateState(uid: string): PrivatePlayerState {
    const d = this.data;
    const hand = d.playerHands[uid] || [];
    const mySub = d.submissions.find(s => s.playerId === uid);
    const myVote = d.votes.find(v => v.voterId === uid);
    return {
      playerId: uid, hand,
      selectedCardId: mySub ? mySub.cardId : null,
      confirmedSubmission: !!mySub,
      selectedVoteCardId: myVote ? myVote.cardId : null,
      confirmedVote: !!myVote,
      reconnectToken: uid,
    };
  }
}

export function genCode(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 6; i++) code += chars.charAt(Math.floor(Math.random() * chars.length));
  return code;
}
