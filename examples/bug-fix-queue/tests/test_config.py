import unittest

from src.config import resolve_settings


class ResolveSettingsTest(unittest.TestCase):
    def test_file_value_overrides_environment_default(self):
        # BUG-101: an explicit config file must win over an inherited default.
        resolved = resolve_settings(
            env_defaults={"timeout": 30, "region": "us-east-1"},
            file_settings={"timeout": 5},
        )
        self.assertEqual(resolved["timeout"], 5)

    def test_environment_supplies_keys_the_file_omits(self):
        resolved = resolve_settings(
            env_defaults={"timeout": 30, "region": "us-east-1"},
            file_settings={"timeout": 5},
        )
        self.assertEqual(resolved["region"], "us-east-1")

    def test_inputs_are_not_mutated(self):
        env = {"timeout": 30}
        file_settings = {"timeout": 5}
        resolve_settings(env, file_settings)
        self.assertEqual(env, {"timeout": 30})
        self.assertEqual(file_settings, {"timeout": 5})


if __name__ == "__main__":
    unittest.main()
