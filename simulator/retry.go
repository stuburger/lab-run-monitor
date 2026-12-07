package main

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
)

// ClaimResult is what a retry request found when it looked at the step.
type ClaimResult int

const (
	Claimed        ClaimResult = iota // this call moved the step from failed to pending
	AlreadyClaimed                    // an earlier call already retried the attempt the caller saw fail
	NotRetryable                      // the instrument said retrying cannot succeed
	NotFailed                         // the attempt the caller named has not failed
	StaleAttempt                      // the step has moved on past the attempt the caller named
	UnknownStep                       // no step with that id in this run
	BadAttempt                        // the caller named an attempt that has not happened
)

// CurrentAttempt asks ClaimRetry to use whatever attempt the step is on now.
// Convenient, but only a request that names its attempt is safe to repeat.
const CurrentAttempt = 0

// Claim is the outcome of ClaimRetry.
type Claim struct {
	Result ClaimResult
	// NextAttempt is the attempt the retry runs as. Set for Claimed and
	// AlreadyClaimed.
	NextAttempt int
	// Step is a copy of the step as it is after the call.
	Step Step
}

// ClaimRetry claims a retry of attempt `seen`: the attempt the caller saw fail.
//
// The decision and the state change are one critical section on purpose: two
// callers racing for the same failed step would otherwise both find it failed,
// and one failure would become two attempts. The transition itself is the
// claim -- the first caller moves the step out of failed and everyone else
// fails their own guard.
//
// Naming the attempt makes the claim idempotent without storing anything: the
// step's own attempt counter says whether the retry of `seen` already
// happened. The engine increments Attempt when it dispatches, so a claimed
// step still reads `seen` while pending, and `seen+1` once dispatched. Only
// ClaimRetry puts a step with Attempt >= 1 back to pending.
func (r *Run) ClaimRetry(stepID string, seen int) Claim {
	r.Mu.Lock()
	defer r.Mu.Unlock()

	s, ok := r.Steps[stepID]
	if !ok {
		return Claim{Result: UnknownStep}
	}
	if seen < 0 {
		return Claim{Result: BadAttempt, Step: *s}
	}
	if seen == CurrentAttempt {
		if s.Attempt == 0 { // never dispatched, so it never failed
			return Claim{Result: NotFailed, Step: *s}
		}
		seen = s.Attempt
	}

	switch {
	// The retry of `seen` was dispatched. Its status may be anything,
	// including failed again; the caller reads that from Step.
	case s.Attempt == seen+1:
		return Claim{Result: AlreadyClaimed, NextAttempt: seen + 1, Step: *s}

	// Claimed, not yet dispatched. Checked before NotFailed: a second
	// identical request finds the step pending, not failed.
	case s.Attempt == seen && s.Status == StatusPending:
		return Claim{Result: AlreadyClaimed, NextAttempt: seen + 1, Step: *s}

	case s.Attempt > seen+1:
		return Claim{Result: StaleAttempt, Step: *s}

	case s.Attempt < seen:
		return Claim{Result: BadAttempt, Step: *s}

	// From here on s.Attempt == seen.
	case s.Status != StatusFailed:
		return Claim{Result: NotFailed, Step: *s}

	// Error is set while Status is failed. A plate reader whose calibration
	// expired fails the same way however many times it is asked.
	case s.Error != nil && !s.Error.Retryable:
		return Claim{Result: NotRetryable, Step: *s}
	}

	s.Status = StatusPending
	s.refused = false
	s.StartedAt, s.EndedAt, s.Error = nil, nil, nil
	return Claim{Result: Claimed, NextAttempt: seen + 1, Step: *s}
}

// retryRequest is the optional body of POST /runs/{id}/steps/{stepID}/retry.
type retryRequest struct {
	// Attempt is the attempt the caller saw fail. Send it to make the request
	// safe to repeat. Omitted means the step's current attempt.
	Attempt *int `json:"attempt"`
}

// retryAccepted is the 202 body. The retry is accepted, not done: only the
// events that follow on the stream confirm it.
type retryAccepted struct {
	RunID       string `json:"run_id"`
	StepID      string `json:"step_id"`
	NextAttempt int    `json:"next_attempt"`
	Status      string `json:"status"`
}

// retryRefused is the body of every 4xx. Error is stable and meant for code;
// Message is meant for a person. Step is the step as it is now, so the caller
// can act without a second request.
type retryRefused struct {
	Error   string `json:"error"`
	Message string `json:"message"`
	Step    *Step  `json:"step,omitempty"`
}

// handleRetry serves POST /runs/{id}/steps/{stepID}/retry for two callers: a
// scientist clicking a button, and an integrator's script that has just
// noticed a run is blocked.
//
//	202 retry accepted, or already accepted for this attempt (same body)
//	400 malformed body, or an attempt that has not happened
//	404 no such step (no such run is answered in http.go)
//	409 not failed, not retryable, or the step has moved past that attempt
func handleRetry(w http.ResponseWriter, req *http.Request, run *Run, stepID string) {
	seen := CurrentAttempt
	var body retryRequest
	dec := json.NewDecoder(req.Body)
	dec.DisallowUnknownFields()
	err := dec.Decode(&body)
	if err == nil && dec.More() {
		// Data after the object: refused, not silently ignored (code review #8).
		err = errors.New("trailing data after the JSON object")
	}
	if err != nil && !errors.Is(err, io.EOF) {
		writeJSON(w, http.StatusBadRequest, retryRefused{
			Error:   "bad_request",
			Message: "The body must be empty or a JSON object like {\"attempt\": 1}.",
		})
		return
	}
	if body.Attempt != nil {
		if *body.Attempt < 1 {
			writeJSON(w, http.StatusBadRequest, retryRefused{
				Error:   "bad_attempt",
				Message: "attempt is the attempt you saw fail, starting at 1.",
			})
			return
		}
		seen = *body.Attempt
	}

	c := run.ClaimRetry(stepID, seen)
	step := &c.Step
	switch c.Result {
	case Claimed, AlreadyClaimed:
		writeJSON(w, http.StatusAccepted, retryAccepted{
			RunID: run.ID, StepID: stepID, NextAttempt: c.NextAttempt, Status: c.Step.Status,
		})
	case UnknownStep:
		writeJSON(w, http.StatusNotFound, retryRefused{
			Error:   "unknown_step",
			Message: "This run has no step " + stepID + ".",
		})
	case BadAttempt:
		writeJSON(w, http.StatusBadRequest, retryRefused{
			Error:   "bad_attempt",
			Message: stepID + " has not reached that attempt.",
			Step:    step,
		})
	case StaleAttempt:
		writeJSON(w, http.StatusConflict, retryRefused{
			Error:   "stale_attempt",
			Message: stepID + " has moved past that attempt. Check its current attempt and status.",
			Step:    step,
		})
	case NotFailed:
		writeJSON(w, http.StatusConflict, retryRefused{
			Error:   "not_failed",
			Message: stepID + " has not failed, so there is nothing to retry.",
			Step:    step,
		})
	case NotRetryable:
		msg := stepID + " cannot be retried."
		if c.Step.Error != nil && c.Step.Error.Detail != "" {
			msg = stepID + " cannot be retried: " + c.Step.Error.Detail + "."
		}
		writeJSON(w, http.StatusConflict, retryRefused{
			Error: "not_retryable", Message: msg, Step: step,
		})
	}
}
