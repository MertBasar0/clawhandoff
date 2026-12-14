import { githubCloneUrl, parseCandidateRef, type CandidateRefLocation } from "../candidate-ref.js";
import type { GitVerifier } from "../git-verifier.js";
import type { GitHubReconciler, PullRequestHead } from "../github-reconciler.js";
import type { BridgeStore } from "../store.js";
import {
  BridgeError,
  type ObservedResult,
  type ReportedResult,
  type SessionRecord,
} from "../types.js";
import type { ArtifactVerifier } from "./types.js";

export interface GitArtifactVerifyInput {
  session: SessionRecord;
  candidateRef?: string;
  reported?: ReportedResult;
  remoteSource?: string;
  requireWorktreeCandidate?: boolean;
  preferPullRequestHead?: boolean;
}

export interface GitArtifactVerifierDeps {
  gitVerifier: GitVerifier;
  githubReconciler: GitHubReconciler;
  store: BridgeStore;
  resolveExecutionCwd: (session: SessionRecord) => string | undefined;
}

export class GitArtifactVerifier implements ArtifactVerifier<GitArtifactVerifyInput, ObservedResult> {
  readonly kind = "git" as const;

  constructor(private readonly deps: GitArtifactVerifierDeps) {}

  verifiedHead(session: SessionRecord, observed: ObservedResult): string | undefined {
    return observed.reachableRefVerified &&
      observed.baseIsAncestor === true &&
      observed.lockedPathsClean === true &&
      (!session.expectedTreeSha || observed.treeMatchesExpected === true)
      ? observed.observedHeadSha
      : undefined;
  }

  async verify(input: GitArtifactVerifyInput): Promise<ObservedResult> {
    const { session, candidateRef, reported } = input;
    const reportedPrUrl = reported?.prUrl;
    const remoteSource = input.remoteSource ?? session.remoteUrlOrPath ?? session.localRepoPath;
    const preferPullRequestHead = input.preferPullRequestHead ?? true;
    const ledger = this.deps.store.getPublicationLedger(session.handoffId);
    let git: ObservedResult = { reachableRefVerified: false, reconciledPrState: "none" };

    if (candidateRef && remoteSource) {
      // A target may report owner/repo:<ref>. A ref in another repository is fetched from GitHub.
      const location = parseCandidateRef(candidateRef, session.repoId);
      const worktree = this.deps.resolveExecutionCwd(session);
      const worktreeCandidate =
        worktree &&
        !input.remoteSource &&
        !candidateRef.includes(":") &&
        session.publisherOwner === "remote_gated" &&
        !session.envelope.requestedCapabilities.allowBranchPush &&
        reported?.candidateCommitSha &&
        candidateRef === (reported.candidateRef ?? reported.candidateCommitSha)
          ? {
              path: worktree,
              commitSha: reported.candidateCommitSha,
              required: input.requireWorktreeCandidate === true,
            }
          : undefined;
      const prUrl = reportedPrUrl ?? ledger.prUrl;
      const prHead =
        location && prUrl && preferPullRequestHead && !worktreeCandidate?.required
          ? await this.candidatePullRequestHead(session, location, prUrl)
          : undefined;
      git = location
        ? await this.verifyCandidateLocation(session, remoteSource, location, prHead, worktreeCandidate)
        : {
            ...git,
            verificationNotes: [
              `Refusing candidateRef "${candidateRef}": expected a plain Git ref or owner/repo:<ref>.`,
            ],
          };
    }

    if (git.verificationError) {
      throw new BridgeError("GIT_VERIFICATION_FAILED", git.verificationError);
    }
    if (session.publisherOwner === "none" && !reportedPrUrl && !ledger.attempted && !ledger.prUrl) {
      return git;
    }

    const update = session.envelope.gitContext.updatePullRequest;
    if (update && session.expectedTreeSha) {
      // The pull request exists by contract. Only its head says whether this handoff's update landed.
      const pr = await this.deps.githubReconciler.reconcilePullRequestUpdate({
        repoId: session.repoId,
        url: update.url,
        expectedHeadSha: update.expectedHeadSha,
        publishedTreeSha: session.expectedTreeSha,
      });
      const foreign =
        reportedPrUrl && reportedPrUrl !== update.url
          ? `The target reported another pull request (${reportedPrUrl}) than the one this handoff updates.`
          : undefined;
      return {
        ...git,
        reconciledPrState: foreign ? "uncertain_in_flight" : pr.prState,
        reconciledPrUrl: pr.prUrl,
        verificationError: pr.verificationError,
        verificationNotes: [...(git.verificationNotes ?? []), pr.note, ...(foreign ? [foreign] : [])],
      };
    }

    const pr = await this.deps.githubReconciler.reconcilePullRequest({
      repoId: session.repoId,
      handoffId: session.handoffId,
      headRef: ledger.attempted ? ledger.headRef : candidateRef,
      headSha: ledger.attempted ? ledger.headSha : git.observedHeadSha,
      priorState: ledger.attempted || ledger.prUrl ? ledger.prState : "none",
      priorUrl: ledger.prUrl,
      reportedPrUrl,
    });
    return {
      ...git,
      reconciledPrState: pr.prState,
      reconciledPrUrl: pr.prUrl,
      verificationError: pr.verificationError,
    };
  }

  /**
   * The pull request whose head is the candidate ref, when GitHub confirms it: its head branch is
   * the candidate branch (or the candidate is its `refs/pull/<n>/head`), in the same repository.
   */
  private async candidatePullRequestHead(
    session: SessionRecord,
    location: CandidateRefLocation,
    prUrl: string,
  ): Promise<PullRequestHead | undefined> {
    const head = await this.deps.githubReconciler.pullRequestHead({
      repoId: session.repoId,
      url: prUrl,
    });
    if (!head) return undefined;
    const sameRef =
      location.ref === `refs/pull/${head.number}/head` ||
      location.ref.replace(/^refs\/heads\//, "") === head.headRefName;
    const sameRepository =
      !location.repository ||
      head.headRepository?.toLowerCase() === location.repository.toLowerCase();
    return sameRef && sameRepository ? head : undefined;
  }

  /**
   * Verifies a candidate ref. When it is a pull request's head, the pull request head is what was
   * published, so it wins over the configured source: the configured source is used only when it
   * serves exactly that head commit, and otherwise `refs/pull/<n>/head` is fetched from the pull
   * request's repository. A fork that never received the branch, or holds an older copy of it,
   * then no longer hides a published head.
   */
  private async verifyCandidateLocation(
    session: SessionRecord,
    remoteSource: string,
    location: CandidateRefLocation,
    prHead: PullRequestHead | undefined,
    worktreeCandidate?: { path: string; commitSha: string; required: boolean },
  ): Promise<ObservedResult> {
    const verify = (
      candidateRef: string,
      candidateRemoteUrlOrPath?: string,
      candidateWorktree?: { path: string; commitSha: string; required: boolean },
    ) =>
      this.deps.gitVerifier.verifyCandidate({
        remoteUrlOrPath: remoteSource,
        ...(candidateRemoteUrlOrPath ? { candidateRemoteUrlOrPath } : {}),
        localRepoPath: session.localRepoPath,
        ...(candidateWorktree ? { worktreeCandidate: candidateWorktree } : {}),
        candidateRef,
        pinnedBaseCommitSha: session.pinnedBaseCommitSha,
        pinnedSourceCommitSha: session.pinnedSourceCommitSha,
        expectedTreeSha: session.expectedTreeSha,
        lockedPaths: session.lockedPaths,
      });

    const configured = await verify(
      location.ref,
      location.repository ? githubCloneUrl(location.repository) : undefined,
      worktreeCandidate,
    );
    if (
      !prHead ||
      configured.verificationError ||
      (configured.reachableRefVerified && configured.observedHeadSha === prHead.headSha)
    ) {
      return configured;
    }

    const pullRef = `refs/pull/${prHead.number}/head`;
    const why = configured.reachableRefVerified
      ? `The configured source has ${location.ref} at ${configured.observedHeadSha}, but ${prHead.url} is at ${prHead.headSha}.`
      : `The configured source does not serve ${location.ref}.`;
    const fromPullRequest = await verify(pullRef, githubCloneUrl(prHead.repository));
    if (!fromPullRequest.reachableRefVerified) {
      // Nothing better was found. A reachable configured ref still stands, with the mismatch noted.
      const fallback = configured.reachableRefVerified ? configured : fromPullRequest;
      return {
        ...fallback,
        verificationNotes: [
          ...(configured.verificationNotes ?? []),
          why,
          ...(fromPullRequest.verificationNotes ?? []),
        ],
      };
    }

    const lagging =
      fromPullRequest.observedHeadSha !== prHead.headSha
        ? [
            `${pullRef} is at ${fromPullRequest.observedHeadSha}, while GitHub reports ${prHead.headSha} as the pull request head; GitHub may not have updated the pull ref yet.`,
          ]
        : [];
    return {
      ...fromPullRequest,
      verificationNotes: [
        `${why} Verified the pull request head ${pullRef} from ${prHead.repository} instead.`,
        ...lagging,
        ...(fromPullRequest.verificationNotes ?? []),
      ],
    };
  }
}
