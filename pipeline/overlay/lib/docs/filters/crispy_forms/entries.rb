# Copyright (c) 2026 Waylit
# SPDX-License-Identifier: MIT
#
# Entries filter for django-crispy-forms: groups pages by their top-level
# section, with the page title as the entry name.

module Docs
  class CrispyForms
    class EntriesFilter < Docs::EntriesFilter
      def get_name
        node = at_css('h1')
        node ? node.content.delete("¶").strip : slug.split('/').last.tr('_', ' ')
      end

      def include_default_entry?
        false # skip the root page
      end

      def get_type
        return 'Guide' if slug == 'index'
        section = slug.split('/').first
        section.tr('_', ' ').capitalize
      end
    end
  end
end
