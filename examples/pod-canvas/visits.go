//go:build js && wasm

// Browser history belongs to the page. The WASM program decides when a
// renderer result is a new visit, an amendment or a request to traverse.
package main

import "syscall/js"

func main() {
	page := js.Global().Get("podPage")
	var entry js.Value
	page.Set("restore", js.FuncOf(func(_ js.Value, args []js.Value) any {
		entry = args[0]
		if !entry.Truthy() {
			entry = js.ValueOf(map[string]any{"step": 0, "visit": map[string]any{"key": "api"}})
			page.Call("replace", entry)
		}
		page.Call("render", entry)
		return nil
	}))
	page.Set("camera", js.FuncOf(func(_ js.Value, args []js.Value) any {
		visit := entry.Get("visit")
		if cam := visit.Get("camera"); cam.Truthy() && cam.Length() == 3 {
			visit.Set("camera", args[0])
			page.Call("replace", entry)
		}
		return nil
	}))
	page.Set("result", js.FuncOf(func(_ js.Value, args []js.Value) any {
		result := args[0]
		step := entry.Get("step").Int()
		op := result.Get("op").String()
		switch op {
		case "close", "back", "consume":
			if step > 0 {
				page.Call("go", -1, op)
			}
		case "forward":
			page.Call("go", 1, op)
		default:
			if result.Get("push").Bool() {
				entry = js.ValueOf(map[string]any{"step": step + 1, "visit": result.Get("visit"), "previous": entry.Get("visit")})
				page.Call("push", entry)
			} else {
				entry.Set("visit", result.Get("visit"))
				page.Call("replace", entry)
			}
		}
		return nil
	}))
	page.Call("ready")
	select {}
}
