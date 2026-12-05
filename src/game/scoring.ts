/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { CardSubmission, CardVote, RoundScoreDetail } from '../types';

export interface PlayerProfile {
  id: string;
  displayName: string;
  avatarUrl: string;
  score: number;
}

/** Storyteller penalty when every other player found their card (clue too obvious). */
export const PENALTY_EVERYONE_GUESSED = 3;
/** Storyteller penalty when nobody found their card (clue too obscure). */
export const PENALTY_NOBODY_GUESSED = 2;

export function calculateRoundScores(
  storytellerId: string,
  submissions: CardSubmission[],
  votes: CardVote[],
  players: PlayerProfile[]
): RoundScoreDetail[] {
  const cardOwnerMap = new Map<string, string>();
  submissions.forEach((sub) => { cardOwnerMap.set(sub.cardId, sub.playerId); });

  const storytellerSub = submissions.find((s) => s.playerId === storytellerId);
  const storytellerCardId = storytellerSub ? storytellerSub.cardId : null;

  // Only count votes from players who are actually in the round.
  const playerIds = new Set(players.map((p) => p.id));
  const validVotes = votes.filter((v) => v.voterId !== storytellerId && playerIds.has(v.voterId));
  const correctCount = validVotes.filter((v) => v.cardId === storytellerCardId).length;
  const voterCount = validVotes.length;

  const everyoneGuessed = voterCount > 0 && correctCount === voterCount;
  const nobodyGuessed = correctCount === 0;

  const votesReceivedByPlayer = new Map<string, string[]>();
  players.forEach((p) => votesReceivedByPlayer.set(p.id, []));

  validVotes.forEach((v) => {
    const cardOwnerId = cardOwnerMap.get(v.cardId);
    if (cardOwnerId && cardOwnerId !== v.voterId) {
      const voterObj = players.find((p) => p.id === v.voterId);
      const voterName = voterObj ? voterObj.displayName : v.voterId;
      const currentList = votesReceivedByPlayer.get(cardOwnerId) || [];
      currentList.push(voterName);
      votesReceivedByPlayer.set(cardOwnerId, currentList);
    }
  });

  return players.map((player) => {
    const isStoryteller = player.id === storytellerId;
    const mySub = submissions.find((s) => s.playerId === player.id);
    const myVote = validVotes.find((v) => v.voterId === player.id);

    let storytellerPoints = 0;
    let correctGuessPoints = 0;
    let bonusVotePoints = 0;

    if (isStoryteller) {
      if (everyoneGuessed) storytellerPoints = -PENALTY_EVERYONE_GUESSED;
      else if (nobodyGuessed) storytellerPoints = -PENALTY_NOBODY_GUESSED;
      else storytellerPoints = 3;
    } else {
      if (everyoneGuessed || nobodyGuessed) {
        correctGuessPoints = 2;
      } else {
        const guessedRight = myVote && myVote.cardId === storytellerCardId;
        if (guessedRight) correctGuessPoints = 3;
      }
      const votersForMe = votesReceivedByPlayer.get(player.id) || [];
      bonusVotePoints = votersForMe.length;
    }

    // A score never drops below zero; the round delta reflects what was
    // actually applied.
    const rawTotal = player.score + storytellerPoints + correctGuessPoints + bonusVotePoints;
    const newTotalScore = Math.max(0, rawTotal);
    const totalRoundPoints = newTotalScore - player.score;

    return {
      playerId: player.id,
      displayName: player.displayName,
      avatarUrl: player.avatarUrl,
      isStoryteller,
      submittedCardId: mySub ? mySub.cardId : '',
      votedCardId: myVote ? myVote.cardId : null,
      correctGuessPoints,
      storytellerPoints,
      bonusVotePoints,
      totalRoundPoints,
      newTotalScore,
      votersWhoVotedForMyCard: votesReceivedByPlayer.get(player.id) || [],
    };
  });
}
