package agy

import (
	"context"

	"github.com/bbsteel/session-insight/internal/model"
)

// ReadIndexSnapshotEnvelope captures raw transcript bytes once and hashes them
// into SourceFingerprint alongside the parsed detail and render events.
func (r *Reader) ReadIndexSnapshotEnvelope(ctx context.Context, session model.Session) (*model.IndexSnapshotEnvelope, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	loc, sum, err := r.sessionLocation(session.ID)
	if err != nil {
		return nil, err
	}
	var fingerprint model.SourceFingerprint
	detail, events, err := readSessionWithFingerprint(loc, sum, &fingerprint)
	if err != nil {
		return nil, err
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	revision := string(fingerprint.Algorithm) + ":" + fingerprint.Digest
	missingOrigin := model.NonExactGitEvidence(model.GitEvidenceMissing, model.ReasonAgentGitFactMissing)
	missingStringFact := model.GitFact[string]{
		Assessment:     missingOrigin,
		Source:         model.GitSourceAgentRecorded,
		SourceRevision: revision,
	}
	return &model.IndexSnapshotEnvelope{
		Detail:            detail,
		RenderEvents:      events,
		SourceRevision:    revision,
		SourceFingerprint: fingerprint,
		OriginGit: &model.SessionGitOrigin{
			RepositoryURL: missingStringFact,
			WorktreePath:  missingStringFact,
			Branch:        missingStringFact,
			HeadSHA:       missingStringFact,
			DirtyState: model.GitFact[model.GitDirtyState]{
				Value:          model.GitDirtyUnknown,
				Assessment:     missingOrigin,
				Source:         model.GitSourceAgentRecorded,
				SourceRevision: revision,
			},
		},
		Finalization: model.SessionFinalizationEvidence{
			State:            model.SessionFinalizationUnknown,
			SignalKind:       model.SessionSignalNone,
			Assessment:       model.NonExactSessionEvidence(model.SessionEvidenceMissing, model.ReasonSessionStateNotRecorded),
			SignalAssessment: model.NonExactSessionEvidence(model.SessionEvidenceMissing, model.ReasonSessionStateNotRecorded),
		},
	}, nil
}
