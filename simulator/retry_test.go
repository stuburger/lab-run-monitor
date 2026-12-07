package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
)

// The retry contract, case by case. See decisions.md D7.
func TestRetryContract(t *testing.T) {
	retryable := &StepError{Code: "SETPOINT_NOT_REACHED", Instrument: "incubator-1", Detail: "chamber did not reach 37.0C", Retryable: true}
	permanent := &StepError{Code: "CALIBRATION_EXPIRED", Instrument: "plate-reader-1", Detail: "last calibration was 41 days ago", Retryable: false}

	set := func(status string, attempt int, err *StepError) func(*Step) {
		return func(s *Step) { s.Status, s.Attempt, s.Error = status, attempt, err }
	}

	cases := []struct {
		name  string
		step  string
		setup func(*Step)
		body  string

		wantCode   int
		wantError  string // for 4xx
		wantNext   int    // for 202
		wantStatus string // status in the 202 body, and the step's status afterwards
		wantTry    int    // the step's Attempt afterwards
	}{
		{name: "failed, names its attempt", step: "warm_reagent_plate", setup: set(StatusFailed, 1, retryable),
			body: `{"attempt":1}`, wantCode: 202, wantNext: 2, wantStatus: StatusPending, wantTry: 1},
		{name: "failed, no body uses the current attempt", step: "warm_reagent_plate", setup: set(StatusFailed, 1, retryable),
			body: ``, wantCode: 202, wantNext: 2, wantStatus: StatusPending, wantTry: 1},
		{name: "claimed, not yet dispatched: same answer", step: "warm_reagent_plate", setup: set(StatusPending, 1, nil),
			body: `{"attempt":1}`, wantCode: 202, wantNext: 2, wantStatus: StatusPending, wantTry: 1},
		{name: "retry already dispatched: same answer, current status", step: "warm_reagent_plate", setup: set(StatusRunning, 2, nil),
			body: `{"attempt":1}`, wantCode: 202, wantNext: 2, wantStatus: StatusRunning, wantTry: 2},
		{name: "retry already failed again: same answer, says so", step: "warm_reagent_plate", setup: set(StatusFailed, 2, retryable),
			body: `{"attempt":1}`, wantCode: 202, wantNext: 2, wantStatus: StatusFailed, wantTry: 2},
		{name: "step has moved past that attempt", step: "warm_reagent_plate", setup: set(StatusRunning, 3, nil),
			body: `{"attempt":1}`, wantCode: 409, wantError: "stale_attempt", wantStatus: StatusRunning, wantTry: 3},
		{name: "attempt finished, nothing to retry", step: "warm_reagent_plate", setup: set(StatusDone, 1, nil),
			body: `{"attempt":1}`, wantCode: 409, wantError: "not_failed", wantStatus: StatusDone, wantTry: 1},
		{name: "never dispatched, no body", step: "fill_sample_plate", setup: set(StatusPending, 0, nil),
			body: ``, wantCode: 409, wantError: "not_failed", wantStatus: StatusPending, wantTry: 0},
		{name: "not retryable stays failed", step: "read_plate", setup: set(StatusFailed, 1, permanent),
			body: `{"attempt":1}`, wantCode: 409, wantError: "not_retryable", wantStatus: StatusFailed, wantTry: 1},
		{name: "not retryable, no body", step: "read_plate", setup: set(StatusFailed, 1, permanent),
			body: ``, wantCode: 409, wantError: "not_retryable", wantStatus: StatusFailed, wantTry: 1},
		{name: "attempt that has not happened", step: "warm_reagent_plate", setup: set(StatusFailed, 1, retryable),
			body: `{"attempt":5}`, wantCode: 400, wantError: "bad_attempt", wantStatus: StatusFailed, wantTry: 1},
		{name: "attempt zero", step: "warm_reagent_plate", setup: set(StatusFailed, 1, retryable),
			body: `{"attempt":0}`, wantCode: 400, wantError: "bad_attempt", wantStatus: StatusFailed, wantTry: 1},
		{name: "unknown field is refused, not ignored", step: "warm_reagent_plate", setup: set(StatusFailed, 1, retryable),
			body: `{"attempts":1}`, wantCode: 400, wantError: "bad_request", wantStatus: StatusFailed, wantTry: 1},
		{name: "malformed body", step: "warm_reagent_plate", setup: set(StatusFailed, 1, retryable),
			body: `{`, wantCode: 400, wantError: "bad_request", wantStatus: StatusFailed, wantTry: 1},
		// Code review #8: data after the object is refused, not silently ignored.
		{name: "trailing data after the object", step: "warm_reagent_plate", setup: set(StatusFailed, 1, retryable),
			body: `{"attempt":1} junk`, wantCode: 400, wantError: "bad_request", wantStatus: StatusFailed, wantTry: 1},
		{name: "two objects", step: "warm_reagent_plate", setup: set(StatusFailed, 1, retryable),
			body: `{"attempt":1}{"attempt":2}`, wantCode: 400, wantError: "bad_request", wantStatus: StatusFailed, wantTry: 1},
		{name: "unknown step", step: "no_such_step",
			body: `{"attempt":1}`, wantCode: 404, wantError: "unknown_step"},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			srv, ts, runID := newRetryServer(t)
			run := srv.run(runID)
			if tc.setup != nil {
				run.Mu.Lock()
				tc.setup(run.Steps[tc.step])
				run.Mu.Unlock()
			}

			code, body := postRetry(t, ts.URL, runID, tc.step, tc.body)
			if code != tc.wantCode {
				t.Fatalf("status %d, want %d; body %v", code, tc.wantCode, body)
			}
			if tc.wantCode == 202 {
				if got := int(body["next_attempt"].(float64)); got != tc.wantNext {
					t.Errorf("next_attempt %d, want %d", got, tc.wantNext)
				}
				if got := body["status"]; got != tc.wantStatus {
					t.Errorf("status in body %v, want %q", got, tc.wantStatus)
				}
			} else {
				if got := body["error"]; got != tc.wantError {
					t.Errorf("error %v, want %q", got, tc.wantError)
				}
				if msg, _ := body["message"].(string); msg == "" {
					t.Error("a refusal carries a message for a person")
				}
			}

			if tc.setup == nil {
				return
			}
			s, _ := run.Step(tc.step)
			if s.Status != tc.wantStatus || s.Attempt != tc.wantTry {
				t.Errorf("step afterwards is %q attempt %d, want %q attempt %d", s.Status, s.Attempt, tc.wantStatus, tc.wantTry)
			}
		})
	}
}

// A refusal for a step that cannot be retried tells the caller why, in the
// instrument's own words, so a script does not need a second request.
func TestNotRetryableCarriesTheInstrumentError(t *testing.T) {
	srv, ts, runID := newRetryServer(t)
	run := srv.run(runID)
	run.Mu.Lock()
	s := run.Steps["read_plate"]
	s.Status, s.Attempt = StatusFailed, 1
	s.Error = &StepError{Code: "CALIBRATION_EXPIRED", Instrument: "plate-reader-1", Detail: "last calibration was 41 days ago",
		Context: map[string]any{"service_ticket": "SVC-3312"}}
	run.Mu.Unlock()

	_, body := postRetry(t, ts.URL, runID, "read_plate", `{"attempt":1}`)
	step, _ := body["step"].(map[string]any)
	stepErr, _ := step["error"].(map[string]any)
	if stepErr["code"] != "CALIBRATION_EXPIRED" {
		t.Fatalf("refusal does not carry the instrument error: %v", body)
	}
	if ctx, _ := stepErr["context"].(map[string]any); ctx["service_ticket"] != "SVC-3312" {
		t.Errorf("context lost: %v", stepErr["context"])
	}
}

// Many callers retrying the same failed attempt at once: exactly one claims
// it, and every one of them is told the same thing.
func TestConcurrentRetriesClaimOnce(t *testing.T) {
	run := NewRun("r-1", defaultWorkflow, NewStream(64), "")
	run.Mu.Lock()
	s := run.Steps["warm_reagent_plate"]
	s.Status, s.Attempt = StatusFailed, 1
	s.Error = &StepError{Code: "SETPOINT_NOT_REACHED", Retryable: true}
	run.Mu.Unlock()

	const callers = 50
	results := make([]Claim, callers)
	var wg sync.WaitGroup
	for i := range callers {
		wg.Add(1)
		go func() {
			defer wg.Done()
			results[i] = run.ClaimRetry("warm_reagent_plate", 1)
		}()
	}
	wg.Wait()

	claimed := 0
	for _, c := range results {
		switch c.Result {
		case Claimed:
			claimed++
		case AlreadyClaimed:
		default:
			t.Fatalf("a concurrent caller got result %d", c.Result)
		}
		if c.NextAttempt != 2 {
			t.Errorf("next attempt %d, want 2", c.NextAttempt)
		}
	}
	if claimed != 1 {
		t.Fatalf("%d callers claimed the retry; one failure must become one attempt", claimed)
	}
}

func newRetryServer(t *testing.T) (*Server, *httptest.Server, string) {
	t.Helper()
	srv := NewServer(Config{ReplayBufferSize: 64})
	ts := httptest.NewServer(srv.Routes())
	t.Cleanup(ts.Close)
	res, err := http.Post(ts.URL+"/runs", "application/json", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	var created struct {
		ID string `json:"id"`
	}
	if err := json.NewDecoder(res.Body).Decode(&created); err != nil {
		t.Fatal(err)
	}
	return srv, ts, created.ID
}

func postRetry(t *testing.T, base, runID, step, body string) (int, map[string]any) {
	t.Helper()
	res, err := http.Post(base+"/runs/"+runID+"/steps/"+step+"/retry", "application/json", strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	var out map[string]any
	if err := json.NewDecoder(res.Body).Decode(&out); err != nil {
		t.Fatalf("response is not JSON: %v", err)
	}
	return res.StatusCode, out
}
