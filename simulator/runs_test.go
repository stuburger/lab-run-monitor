package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// Creating a run with a chosen failure (decisions.md P7). FAIL_STEP stays the
// default; a body can override it per run, so every failure scenario can run
// against one simulator without a restart.

func postRun(t *testing.T, base, body string) (int, map[string]any) {
	t.Helper()
	res, err := http.Post(base+"/runs", "application/json", strings.NewReader(body))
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

func TestCreateRunChoosesItsFailure(t *testing.T) {
	cases := []struct {
		name     string
		envFail  string
		body     string
		status   int
		wantFail string // the run's failAt, when created
		wantErr  string // the error code, when refused
	}{
		{"no body uses FAIL_STEP", "warm_reagent_plate", "", 201, "warm_reagent_plate", ""},
		{"empty object uses FAIL_STEP", "warm_reagent_plate", `{}`, 201, "warm_reagent_plate", ""},
		{"fail_step overrides FAIL_STEP", "warm_reagent_plate", `{"fail_step":"read_plate"}`, 201, "read_plate", ""},
		{"an empty fail_step is a clean run", "warm_reagent_plate", `{"fail_step":""}`, 201, "", ""},
		{"a step not in the workflow is refused", "", `{"fail_step":"make_coffee"}`, 400, "", "unknown_step"},
		{"an unknown field is refused", "", `{"failstep":"read_plate"}`, 400, "", "bad_request"},
		{"trailing data is refused", "", `{"fail_step":"read_plate"} {}`, 400, "", "bad_request"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			srv := NewServer(Config{ReplayBufferSize: 64, FailStep: c.envFail})
			ts := httptest.NewServer(srv.Routes())
			defer ts.Close()

			status, out := postRun(t, ts.URL, c.body)
			if status != c.status {
				t.Fatalf("status %d, want %d (body %v)", status, c.status, out)
			}
			if c.wantErr != "" {
				if out["error"] != c.wantErr {
					t.Fatalf("error %v, want %q", out["error"], c.wantErr)
				}
				if msg, _ := out["message"].(string); msg == "" {
					t.Fatal("a refusal must carry a message a person can read")
				}
				return
			}
			r := srv.run(out["id"].(string))
			if r == nil {
				t.Fatalf("run %v not created", out["id"])
			}
			if r.failAt != c.wantFail {
				t.Fatalf("failAt %q, want %q", r.failAt, c.wantFail)
			}
		})
	}
}
