defmodule HoloMap.RuntimeTest do
  use ExUnit.Case, async: true

  alias HoloMap.Runtime

  # Hologram's interop compiles to a no-op on the server, so these tests read
  # what HoloMap.Runtime.call/3 hands it: the JSON string `invoke` in
  # runtime.mjs parses.
  describe "call/3" do
    test "sends an atom in the arguments as its name, even one that names a browser global" do
      # Hologram's interop would hand MapLibre `window.top`, `window.self`,
      # `window.name` and `window.status` for these, and the runtime's own
      # `request` function for :request.
      assert Runtime.__call__("setFeatureState", [
               %{"source" => "cities", "id" => 7},
               %{mode: :top, by: :self, label: :name, at: :status, via: :request}
             ]) ==
               ~s({"args":[{"id":7,"source":"cities"},) <>
                 ~s({"at":"status","by":"self","label":"name","mode":"top","via":"request"}],) <>
                 ~s("method":"setFeatureState"})

      assert Runtime.__call__("setFilter", ["cities", ["==", ["get", "kind"], :parent]]) ==
               ~s({"args":["cities",["==",["get","kind"],"parent"]],"method":"setFilter"})
    end

    test "sends a method given as an atom as its name" do
      assert Runtime.__call__(:stop, []) == ~s({"args":[],"method":"stop"})
    end

    # What Hologram's interop made of each term, which the JSON keeps.
    test "sends tuples, a keyword list's pairs among them, as lists, as the interop did" do
      assert Runtime.__call__("easeTo", [%{"offset" => {0, 24}, "padding" => %{top: 40}}]) ==
               ~s({"args":[{"offset":[0,24],"padding":{"top":40}}],"method":"easeTo"})

      assert Runtime.__call__("fitBounds", [{{-71.0, 19.0}, {-70.0, 20.0}}, [padding: 10]]) ==
               ~s({"args":[[[-71.0,19.0],[-70.0,20.0]],[["padding",10]]],"method":"fitBounds"})
    end

    test "sends nil, booleans, numbers, strings and maps as JSON" do
      assert Runtime.__call__("setPaintProperty", [
               "cities-circles",
               "circle-opacity",
               %{"stops" => [[0, 0.5], [12, 1]], "default" => nil, "on" => true, 3 => "three"}
             ]) ==
               ~s({"args":["cities-circles","circle-opacity",) <>
                 ~s({"3":"three","default":null,"on":true,"stops":[[0,0.5],[12,1]]}],) <>
                 ~s("method":"setPaintProperty"})
    end

    test "refuses what JSON cannot carry, before anything is sent" do
      for value <- [
            %Hologram.JS.NativeValue{type: :object, value: 1},
            &Function.identity/1,
            self(),
            make_ref()
          ] do
        assert_raise ArgumentError, ~r/HoloMap.JSON cannot encode/, fn ->
          Runtime.call("explorer", "setPaintProperty", ["cities-circles", "circle-color", value])
        end
      end

      assert_raise ArgumentError, ~r/cannot use 1.5 as an object key/, fn ->
        Runtime.call("explorer", "setFeatureState", [%{source: "cities", id: 7}, %{1.5 => true}])
      end
    end

    test "returns :ok" do
      assert Runtime.call("explorer", "setFeatureState", [%{source: "cities", id: 7}, %{on: :top}]) ==
               :ok

      assert Runtime.call("explorer", "resize") == :ok
    end
  end
end
