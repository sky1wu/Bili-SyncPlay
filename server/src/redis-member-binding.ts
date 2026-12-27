// A reconnect can keep both memberId and memberToken. A kick can leave the
// session id in the member hash until the socket closes. Require all three.
export type MemberBinding = {
  memberId: string;
  sessionId: string;
  memberToken: string;
};

export type RedisMemberKeys = (
  redisUrl: string,
  code: string,
) => readonly [members: string, tokens: string] | null;

export function memberBindingArgs(member: MemberBinding) {
  return [member.memberId, member.sessionId, member.memberToken];
}

// Shared by dedup, profile and room writes. Bindings are read in the very
// script that mutates state so a delayed command cannot outlive its seat.
export const MEMBER_BOUND_LUA = `
local function memberBound(members, tokens, memberId, sessionId, memberToken)
  return redis.call("HGET", members, memberId) == sessionId
    and redis.call("HGET", tokens, memberId) == memberToken
end
`;
