defmodule HoloMap.EventTest do
  use ExUnit.Case, async: true

  doctest HoloMap.Event

  alias HoloMap.Event

  test "a bare atom targets the page" do
    assert Event.normalize(:clicked) == %{
             "action" => "clicked",
             "target" => "page",
             "params" => %{}
           }
  end

  test "nil means no listener at all" do
    assert Event.normalize(nil) == nil
  end

  test "longhand maps carry a target and params" do
    assert Event.normalize(%{action: :clicked, target: "sidebar", params: %{layer: "parcels"}}) ==
             %{
               "action" => "clicked",
               "target" => "sidebar",
               "params" => %{"layer" => "parcels"}
             }
  end

  test "keyword lists work wherever maps do" do
    assert Event.normalize(action: :clicked, target: "sidebar") ==
             %{"action" => "clicked", "target" => "sidebar", "params" => %{}}
  end

  test "string keys are accepted alongside atom keys" do
    assert Event.normalize(%{"action" => "clicked"}) ==
             %{"action" => "clicked", "target" => "page", "params" => %{}}
  end

  test "params keys are normalised to strings" do
    # Hologram turns JS object keys back into atoms on the way in, so an atom
    # key and a string key would otherwise collapse into one entry there.
    assert %{"params" => %{"a" => 1, "b" => 2}} =
             Event.normalize(%{action: :x, params: %{:a => 1, "b" => 2}})
  end

  test "raises when no action is given" do
    assert_raise ArgumentError, ~r/must have an :action key/, fn ->
      Event.normalize(%{target: "sidebar"})
    end
  end

  test "raises on an unusable handler value" do
    assert_raise ArgumentError, ~r/expected an action name atom/, fn ->
      Event.normalize("clicked")
    end
  end

  describe "rate limits" do
    test "a throttle or a debounce in milliseconds travels with the handler" do
      assert Event.normalize(%{action: :moved, throttle: 100}) == %{
               "action" => "moved",
               "target" => "page",
               "params" => %{},
               "throttle" => 100
             }

      assert Event.normalize(action: :settled, target: "sidebar", debounce: 250) == %{
               "action" => "settled",
               "target" => "sidebar",
               "params" => %{},
               "debounce" => 250
             }

      assert Event.normalize(%{"action" => "moved", "throttle" => 50})["throttle"] == 50
    end

    test "zero is accepted and means every event" do
      assert Event.normalize(%{action: :moved, throttle: 0})["throttle"] == 0
      assert Event.normalize(%{action: :moved, debounce: 0})["debounce"] == 0
    end

    test "a handler without one carries neither key" do
      handler = Event.normalize(%{action: :moved, throttle: nil, debounce: nil})

      refute Map.has_key?(handler, "throttle")
      refute Map.has_key?(handler, "debounce")
    end

    test "normalising a normalised handler changes nothing" do
      handler = Event.normalize(%{action: :moved, target: "sidebar", throttle: 100})

      assert Event.normalize(handler) == handler
    end

    test "raises for both at once" do
      assert_raise ArgumentError, ~r/either :throttle or :debounce, not both/, fn ->
        Event.normalize(%{action: :moved, throttle: 100, debounce: 100})
      end
    end

    test "raises for a value that is not a non-negative integer of milliseconds" do
      for value <- [-1, 1.5, "100", :fast] do
        assert_raise ArgumentError, ~r/expected :throttle to be a non-negative integer/, fn ->
          Event.normalize(%{action: :moved, throttle: value})
        end

        assert_raise ArgumentError, ~r/expected :debounce to be a non-negative integer/, fn ->
          Event.normalize(%{action: :moved, debounce: value})
        end
      end
    end
  end
end
